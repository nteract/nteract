import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { VirtualTimeScheduler } from "rxjs";
import { definitionAssets } from "@nteract/output-frame/schema";
import { preparePayload } from "@nteract/output-frame/payload";
// Resolve the installed package, whose dependencies belong to the Pages install.
// A direct checkout import accidentally relies on root-level node_modules.
const {
  createWidgetSession,
  localModel,
  scopedModel,
  WIDGET_STATES,
  widgetTransition,
  VIEW_STATES,
  viewTransition,
} = await import(new URL("./anywidget.ts", import.meta.resolve("@nteract/output-frame/runtime")));

const asset = (text, mediaType = "text/javascript") => ({
  bytes: new TextEncoder().encode(text),
  mediaType,
});
function fixture(
  t,
  { view = {}, assets = { entry: asset("root") }, data, loadModule, ...options } = {},
) {
  const dom = new JSDOM("<main></main>");
  const lifetime = new AbortController();
  t.after(() => {
    lifetime.abort();
    dom.window.close();
  });
  const payload = { ...preparePayload({ kind: "module", ...view, assets }), data };
  const errors = [];
  const session = createWidgetSession(payload, {
    document: dom.window.document,
    signal: lifetime.signal,
    loadModule: (bytes) => loadModule(new TextDecoder().decode(bytes)),
    diagnostic: (error) => errors.push(error),
    ...options,
  });
  return {
    session,
    lifetime,
    errors,
    el: dom.window.document.querySelector("main"),
    doc: dom.window.document,
  };
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

test("AFM local changes and listener removal never require a backend", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const model = localModel({ count: 0 });
  let calls = 0;
  const changed = (...args) => {
    assert.equal(args.length, 0);
    calls++;
  };
  model.on("change:count", changed);
  model.on("change:other", changed);
  model.set("count", 1);
  model.set("count", 1);
  model.save_changes();
  assert.equal(calls, 1);
  assert.equal(model.get("count"), 1);
  model.off(null, changed);
  model.set("other", 2);
  assert.equal(calls, 1);
  model.on("msg:custom", () => assert.fail("No backend messages should be invented"));
  model.send({ action: "calculate" });
  model.send({ action: "calculate" }, undefined, [new ArrayBuffer(1)]);
  assert.equal(warn.mock.callCount(), 1, "one warning per model, and no throw");
});

test("change fires once after keys change together, and counts as listening to every key", async () => {
  const model = localModel({ a: 0, b: 0 });
  assert.equal(model.listening("a"), false);
  const seen = [];
  model.on("change", () => seen.push(["change", model.get("a"), model.get("b")]));
  model.on("change:a", () => seen.push(["change:a", model.get("a"), model.get("b")]));
  assert.equal(model.listening("b"), true);
  model.set("a", 1);
  model.set("b", 2);
  assert.deepEqual(seen, [["change:a", 1, 0]]);
  await settle();
  assert.deepEqual(seen.at(-1), ["change", 1, 2]);
  model.set("b", 2);
  await settle();
  assert.equal(seen.length, 2, "an equal value changes nothing");
  model.set("b", 3);
  model.off();
  await settle();
  assert.equal(seen.length, 2, "a listener removed before the event does not run");
});

test("a view's definitions name exactly its assets, and unsafe definitions are refused", () => {
  const view = {
    kind: "module",
    stylesheet: "style",
    state: { count: 0 },
    models: { child: { module: "entry", stylesheet: "style" }, other: { module: "other" } },
  };
  assert.deepEqual(definitionAssets(view), { modules: ["entry", "other"], stylesheets: ["style"] });
  const assets = {
    entry: asset("export default {}"),
    other: asset("export default {}"),
    style: asset("button { color:red }", "text/css"),
  };
  const payload = preparePayload({ ...view, assets });
  assert.deepEqual(payload.models, view.models);
  assert.notEqual(payload.state, view.state);
  for (const bad of [
    { models: { root: { module: "entry" } } },
    { models: { ["__proto__"]: { module: "entry" } } },
    { models: { child: { module: "../entry" } } },
    { models: { child: "entry" } },
    { state: [] },
    { state: { constructor: 1 } },
    {
      models: Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => [`m${i}`, { module: "entry" }]),
      ),
    },
  ])
    assert.throws(() => definitionAssets(bad), undefined, JSON.stringify(bad));
  assert.throws(
    () =>
      preparePayload({
        kind: "module",
        stylesheet: "style",
        assets: { ...assets, style: asset("x"), other: undefined },
      }),
    /exactly/,
  );
  assert.throws(
    () =>
      preparePayload({
        kind: "module",
        stylesheet: "style",
        assets: { entry: assets.entry, style: asset("x") },
      }),
    /text\/css/,
  );
  assert.throws(
    () =>
      preparePayload({ kind: "module", assets: { entry: assets.entry, extra: asset("secret") } }),
    /exactly/,
  );
});

test("each model starts with its state and data, and a data change reaches its own model", async (t) => {
  const models = {};
  const f = fixture(t, {
    view: { state: { count: 1 }, models: { child: { module: "entry", state: { count: 2 } } } },
    data: { "data/rows": [1], "models/child/data/rows": [2] },
    loadModule: async () => ({
      default: {
        async render({ model, host }) {
          models.root = model;
          models.child = await host.getModel("anywidget:child");
          models.child.on("change:rows", () => {});
        },
      },
    }),
  });
  await f.session.render(f.el);
  assert.deepEqual([models.root.get("count"), models.root.get("rows")], [1, [1]]);
  assert.deepEqual([models.child.get("count"), models.child.get("rows")], [2, [2]]);
  assert.equal(f.session.dataDecision("data/rows"), "unhandled");
  assert.equal(f.session.dataDecision("models/child/data/rows"), "apply");
  assert.equal(f.session.dataDecision("data/count"), "unknown", "state is not data");
  assert.equal(f.session.setData("models/child/data/rows", [3]), true);
  assert.deepEqual([models.root.get("rows"), models.child.get("rows")], [[1], [3]]);
  assert.equal(f.session.setData("data/missing", 1), false);
});

test("a named render keeps the named initialize beside it, and default takes precedence", async (t) => {
  const calls = [];
  const f = fixture(t, {
    loadModule: async () => ({
      initialize: () => void calls.push("initialize"),
      render: () => void calls.push("render"),
    }),
  });
  await f.session.render(f.el);
  assert.deepEqual(calls, ["initialize", "render"]);

  const both = [];
  const g = fixture(t, {
    loadModule: async () => ({
      default: { render: () => void both.push("default") },
      render: () => void both.push("named"),
    }),
  });
  await g.session.render(g.el);
  assert.deepEqual(both, ["default"]);
});

test("export default function({ model, el }) runs once as render and surfaces its errors", async (t) => {
  let calls = 0;
  const f = fixture(t, {
    view: { state: { x: 42 } },
    loadModule: async () => ({
      default: function render({ model, el }) {
        calls++;
        el.textContent = `x=${model.get("x")}`;
      },
    }),
  });
  await f.session.render(f.el);
  assert.equal(calls, 1);
  assert.equal(f.el.textContent, "x=42");

  let failingCalls = 0;
  const g = fixture(t, {
    loadModule: async () => ({
      default: function render(_ctx) {
        failingCalls++;
        throw Error("render exploded");
      },
    }),
  });
  await assert.rejects(g.session.render(g.el), /render exploded/);
  assert.equal(failingCalls, 1);
});

test("localModel onSave forwards only locally dirtied keys and applyRemote suppresses JSON-equal echoes", () => {
  const saved = [];
  const changes = [];
  const model = localModel({ a: 1, b: { nested: [1, 2] } }, (patch) => saved.push(patch));
  model.on("change:a", () => changes.push("a"));
  model.on("change:b", () => changes.push("b"));

  model.set("a", 2);
  model.save_changes();
  assert.deepEqual(saved, [{ a: 2 }]);
  model.save_changes();
  assert.deepEqual(saved, [{ a: 2 }], "no-op save_changes when nothing is dirty");

  // JSON-equal remote update fires nothing and dirties nothing.
  model.applyRemote({ a: 2, b: { nested: [1, 2] } });
  assert.deepEqual(changes, ["a"]);

  // Distinct remote update updates value and fires change without marking dirty.
  model.applyRemote({ b: { nested: [3] } });
  assert.deepEqual(model.get("b"), { nested: [3] });
  assert.deepEqual(changes, ["a", "b"]);
  model.save_changes();
  assert.deepEqual(saved, [{ a: 2 }], "remote updates never echo back through save_changes()");
});

test("factory and initialization run once; composition shares models and exports across views", async (t) => {
  let factories = 0,
    initialized = 0,
    disposed = 0,
    childModel,
    host;
  const signals = [];
  const f = fixture(t, {
    view: {
      state: { child: "anywidget:child" },
      models: { child: { module: "child", stylesheet: "style", state: { count: 0 } } },
    },
    assets: {
      entry: asset("root"),
      child: asset("child"),
      style: asset("button { color: red }", "text/css"),
    },
    loadModule: async (code) =>
      code === "root"
        ? {
            default: {
              render(props) {
                host = props.host;
              },
            },
          }
        : {
            default: async () => {
              factories++;
              return {
                async initialize({ model, signal }) {
                  initialized++;
                  childModel = model;
                  signal.addEventListener("abort", () => disposed++);
                  return { getCount: () => model.get("count") };
                },
                render({ model, el, signal }) {
                  signals.push(signal);
                  el.textContent = model.get("count");
                  return () => {
                    assert.equal(signal.aborted, true);
                    disposed++;
                  };
                },
              };
            },
          },
  });
  await f.session.render(f.el);
  const [a, b] = await Promise.all([
    host.getWidget("anywidget:child"),
    host.getWidget("anywidget:child"),
  ]);
  assert.equal(factories, 1);
  assert.equal(initialized, 1);
  assert.equal((await host.getModel("anywidget:child")).get("count"), childModel.get("count"));
  childModel.set("count", 7);
  childModel.save_changes();
  assert.equal(a.exports.getCount(), 7);
  const left = f.el.appendChild(f.doc.createElement("div")),
    right = f.el.appendChild(f.doc.createElement("div"));
  const viewLifetime = new AbortController();
  await a.render({ el: left, signal: viewLifetime.signal });
  await b.render({ el: right });
  assert.equal(right.textContent, "7");
  viewLifetime.abort();
  await settle();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.equal(disposed, 1);
  await assert.rejects(host.getWidget("missing"), /Invalid.*missing/);
  await assert.rejects(host.getModel("anywidget:unknown"), /Unknown.*unknown/);
  assert.equal(f.doc.querySelectorAll("style[data-widget-id]").length, 1);
  f.lifetime.abort();
  await settle();
  assert.equal(disposed, 3);
  assert.equal(f.doc.querySelectorAll("style[data-widget-id]").length, 0);
  assert.deepEqual(f.errors, []);
});

test("removed views abort their signal and late render cleanup runs exactly once", async (t) => {
  let finish,
    signal,
    cleaned = 0;
  const f = fixture(t, {
    loadModule: async () => ({
      default: {
        render(props) {
          signal = props.signal;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      },
    }),
  });
  await f.session.initialize();
  const pending = f.session.render(f.el);
  await settle();
  f.el.remove();
  await settle();
  assert.equal(signal.aborted, true);
  const rejected = assert.rejects(pending, /abort/i);
  finish(() => cleaned++);
  await rejected;
  await settle();
  f.lifetime.abort();
  await settle();
  assert.equal(cleaned, 1);
});

test("theme subscriptions follow each view lifetime and unsubscribe independently", async (t) => {
  let rootHost;
  const hosts = [],
    calls = [0, 0],
    listeners = new Set();
  let removals = 0;
  const notify = () => {
    for (const listener of listeners) listener({ theme: "dark" });
  };
  const f = fixture(t, {
    view: { models: { child: { module: "child" } } },
    assets: { entry: asset("root"), child: asset("child") },
    contextHost: {
      onContextChange(listener) {
        listeners.add(listener);
        return () => {
          removals++;
          listeners.delete(listener);
        };
      },
    },
    loadModule: async (code) => ({
      default: {
        render({ host }) {
          if (code === "root") {
            rootHost = host;
            return;
          }
          const index = hosts.length;
          hosts.push(host);
          host.onContextChange(() => calls[index]++);
        },
      },
    }),
  });
  await f.session.render(f.el);
  const child = await rootHost.getWidget("anywidget:child");
  const left = f.el.appendChild(f.doc.createElement("div"));
  const right = f.el.appendChild(f.doc.createElement("div"));
  const controller = new AbortController();
  await child.render({ el: left, signal: controller.signal });
  await child.render({ el: right });
  notify();
  assert.deepEqual(calls, [1, 1]);
  controller.abort();
  notify(); // Even before asynchronous cleanup, an aborted view receives nothing.
  assert.deepEqual(calls, [1, 2]);
  await settle();
  assert.equal(listeners.size, 1);
  assert.throws(() => hosts[0].onContextChange(() => {}), /abort/i);
  right.remove();
  await settle();
  notify();
  assert.deepEqual(calls, [1, 2]);
  assert.equal(listeners.size, 0);
  assert.throws(() => hosts[1].onContextChange(() => {}), /abort/i);
  const unsubscribe = rootHost.onContextChange(() => assert.fail("unsubscribed"));
  unsubscribe();
  unsubscribe();
  notify();
  assert.equal(removals, 3);
  rootHost.onContextChange(() => assert.fail("disposed root"));
  f.lifetime.abort();
  notify();
  await settle();
  assert.equal(listeners.size, 0);
  assert.equal(removals, 4);
});

test("failed initialization is not retried and no view renders", async (t) => {
  let calls = 0,
    initSignal;
  const f = fixture(t, {
    loadModule: async () => ({
      default: {
        initialize({ signal }) {
          initSignal = signal;
          calls++;
          throw Error("bad init");
        },
        render() {
          assert.fail("must not render");
        },
      },
    }),
  });
  await assert.rejects(f.session.render(f.el), /bad init/);
  await assert.rejects(f.session.render(f.el), /bad init/);
  assert.equal(initSignal.aborted, true);
  assert.equal(calls, 1);
  assert.equal(f.errors.length, 1);
});

test("a child's initialization times out and cleans late completion; the entry's does not", async (t) => {
  const clock = new VirtualTimeScheduler();
  let finish,
    initSignal,
    host,
    cleaned = 0;
  const f = fixture(t, {
    scheduler: clock,
    timeoutMs: 50,
    view: { models: { child: { module: "child" } } },
    assets: { entry: asset("root"), child: asset("child") },
    loadModule: async (code) => ({
      default:
        code === "root"
          ? {
              render(props) {
                host = props.host;
              },
            }
          : {
              initialize({ signal }) {
                initSignal = signal;
                return new Promise((resolve) => {
                  finish = resolve;
                });
              },
            },
    }),
  });
  const rendering = f.session.render(f.el);
  await settle();
  clock.flush();
  await rendering;
  const rejected = assert.rejects(host.getWidget("anywidget:child"), /Model child.*timed out/);
  await settle();
  clock.flush();
  await rejected;
  assert.equal(initSignal.aborted, true);
  finish(() => cleaned++);
  await settle();
  assert.equal(cleaned, 1);
});

test("widget and view transitions are exhaustive and terminal phases cannot revive", () => {
  for (const [states, transition, successors] of [
    [
      WIDGET_STATES,
      widgetTransition,
      {
        idle: { load: "importing" },
        importing: { loaded: "initializing" },
        initializing: { initialized: "ready" },
      },
    ],
    [
      VIEW_STATES,
      viewTransition,
      { initializing: { initialized: "rendering" }, rendering: { rendered: "ready" } },
    ],
  ])
    for (const state of states)
      for (const event of [
        "load",
        "loaded",
        "initialized",
        "rendered",
        "fail",
        "dispose",
        "unknown",
      ])
        assert.equal(
          transition(state, event),
          state === "disposed"
            ? state
            : event === "dispose"
              ? "disposed"
              : state === "failed"
                ? state
                : event === "fail"
                  ? "failed"
                  : (successors[state]?.[event] ?? state),
          `${state}/${event}`,
        );
});

test("removing one view cleans only its listeners, including subscriptions via getModel", async (t) => {
  let host,
    initialized,
    renders = 0;
  const calls = [0, 0],
    offCalls = [0, 0];
  const f = fixture(t, {
    view: { models: { child: { module: "child", state: { count: 0 } } } },
    assets: { entry: asset("root"), child: asset("child") },
    loadModule: async (code) => ({
      default:
        code === "root"
          ? {
              render(props) {
                host = props.host;
              },
            }
          : {
              initialize({ model }) {
                initialized = model;
              },
              async render({ model, host, signal }) {
                const index = renders++;
                // Legacy widgets need not know the host's lifecycle machinery.
                model.on("change:count", () => calls[index]++);
                const same = await host.getModel("anywidget:child");
                assert.equal(same, await host.getModel("anywidget:child"));
                same.on("change:count", () => offCalls[index]++);
                return () => {
                  assert.equal(signal.aborted, true);
                  model.off();
                };
              },
            },
    }),
  });
  await f.session.render(f.el);
  const child = await host.getWidget("anywidget:child");
  const left = f.el.appendChild(f.doc.createElement("div")),
    right = f.el.appendChild(f.doc.createElement("div"));
  await child.render({ el: left });
  await child.render({ el: right });
  initialized.set("count", 1);
  assert.deepEqual(calls, [1, 1]);
  assert.deepEqual(offCalls, [1, 1]);
  left.remove();
  await settle();
  initialized.set("count", 2);
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(offCalls, [1, 2]);
  f.lifetime.abort();
  await settle();
  initialized.set("count", 3);
  assert.deepEqual(calls, [1, 2]);
});

test("a child with its own signal and external DOM still follows its parent view", async (t) => {
  let host,
    childSignal,
    cleaned = 0;
  const own = new AbortController(),
    parent = new AbortController();
  const f = fixture(t, {
    view: { models: { parent: { module: "parent" }, child: { module: "child" } } },
    assets: { entry: asset("root"), parent: asset("parent"), child: asset("child") },
    loadModule: async (code) => ({
      default: {
        async render(props) {
          if (code === "root") {
            host = props.host;
            return;
          }
          if (code === "parent") {
            const child = await props.host.getWidget("anywidget:child");
            const outside = f.doc.body.appendChild(f.doc.createElement("aside"));
            await child.render({ el: outside, signal: own.signal });
            return;
          }
          childSignal = props.signal;
          return () => cleaned++;
        },
      },
    }),
  });
  await f.session.render(f.el);
  const widget = await host.getWidget("anywidget:parent");
  await widget.render({ el: f.el.appendChild(f.doc.createElement("div")), signal: parent.signal });
  parent.abort();
  await settle();
  assert.equal(own.signal.aborted, false);
  assert.equal(childSignal.aborted, true);
  assert.equal(cleaned, 1);
});

test("removal during the initialization wait prevents rendering but preserves the shared model", async (t) => {
  let finish,
    modelSignal,
    rendered = 0;
  const f = fixture(t, {
    loadModule: async () => ({
      default: {
        initialize({ signal }) {
          modelSignal = signal;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
        render() {
          rendered++;
        },
      },
    }),
  });
  const pending = f.session.render(f.el);
  const rejected = assert.rejects(pending, /abort/i);
  await settle();
  f.el.remove();
  await rejected;
  assert.equal(modelSignal.aborted, false);
  finish();
  await settle();
  assert.equal(rendered, 0);
  const replacement = f.doc.body.appendChild(f.doc.createElement("main"));
  await f.session.render(replacement);
  assert.equal(rendered, 1);
});

test("removal immediately after render of an initialized child prevents a detached view", async (t) => {
  let host,
    rendered = 0;
  const f = fixture(t, {
    view: { models: { child: { module: "child" } } },
    assets: { entry: asset("root"), child: asset("child") },
    loadModule: async (code) => ({
      default: {
        render(props) {
          if (code === "root") host = props.host;
          else rendered++;
        },
      },
    }),
  });
  await f.session.render(f.el);
  const child = await host.getWidget("anywidget:child");
  const el = f.el.appendChild(f.doc.createElement("div"));
  const pending = child.render({ el });
  const rejected = assert.rejects(pending, /abort/i);
  el.remove();
  await rejected;
  assert.equal(rendered, 0);
});

test("Page imports have independent buffers and share the widget byte budget", () => {
  const widget = { kind: "module", assets: { entry: asset("export default {}") } };
  const input = asset("export const value = 1");
  const payload = preparePayload({ ...widget, imports: { controls: input } });
  assert.deepEqual(payload.imports.controls.bytes, input.bytes);
  assert.notEqual(payload.imports.controls.bytes.buffer, input.bytes.buffer);
  assert.throws(
    () => preparePayload({ ...widget, imports: { controls: asset("x", "text/css") } }),
    /text.javascript/,
  );
  assert.throws(() => preparePayload({ ...widget, imports: { "./controls": input } }), /bare name/);
  const large = { bytes: new Uint8Array(5 * 1024 * 1024), mediaType: "text/javascript" };
  const imports = Object.fromEntries(Array.from({ length: 6 }, (_, i) => ["module-" + i, large]));
  assert.throws(() => preparePayload({ ...widget, assets: { entry: large }, imports }), /32 MiB/);
});

test("bare React component exports fail with createRender hint while unrelated TypeErrors and createRender errors pass through", async (t) => {
  const hintPattern = /React component exported directly.*createRender/;
  const cases = [
    ["0-arg react.element", () => ({ $$typeof: Symbol.for("react.element"), type: "div" })],
    [
      "1-arg react.transitional.element",
      (props) => ({ $$typeof: Symbol.for("react.transitional.element"), type: "div", props }),
    ],
    [
      "Chrome null useState",
      () => {
        throw new TypeError("Cannot read properties of null (reading 'useState')");
      },
    ],
    [
      "Chrome null React 19 use",
      () => {
        throw new TypeError("Cannot read properties of null (reading 'use')");
      },
    ],
    [
      "Safari null useEffect",
      () => {
        throw new TypeError("null is not an object (evaluating 'dispatcher.useEffect')");
      },
    ],
    [
      "Firefox null useMemo",
      () => {
        throw new TypeError('can\'t access property "useMemo", dispatcher is null');
      },
    ],
  ];
  for (const [label, defaultExport] of cases) {
    const f = fixture(t, { loadModule: async () => ({ default: defaultExport }) });
    await assert.rejects(f.session.render(f.el), hintPattern, label);
    assert.ok(
      f.errors.every((e) => e.message.length <= 200),
      `${label} hint exceeds 200 chars`,
    );
  }

  // Unrelated TypeErrors with "null" and "use*" must NOT be rewritten.
  for (const [label, message] of [
    ["config.useColors on null", "Cannot read properties of null (reading 'useColors')"],
    [
      "destructuring null useContext result",
      "Cannot destructure property 'user' of 'useContext(...)' as it is null.",
    ],
  ]) {
    const f = fixture(t, {
      loadModule: async () => ({
        default: {
          render() {
            throw new TypeError(message);
          },
        },
      }),
    });
    await assert.rejects(f.session.render(f.el), (err) => {
      assert.equal(err.message, message, label);
      return true;
    });
  }

  // A function marked by createRender must never be rewritten as a bare React export.
  const markedRender = () => {
    throw new TypeError("Cannot read properties of null (reading 'useState')");
  };
  markedRender[Symbol.for("nteract.view.createRender")] = true;
  const marked = fixture(t, {
    loadModule: async () => ({ default: { render: markedRender } }),
  });
  await assert.rejects(marked.session.render(marked.el), /reading 'useState'/);
});

test("setLocal fires listeners and keeps the key out of every later save", async () => {
  const saved = [];
  const events = [];
  const model = localModel({ hovered: null, a: 1 }, (patch) => saved.push(patch));
  // A view gets the scoped model, so setLocal has to reach through it.
  const scoped = scopedModel(model, new AbortController().signal);
  scoped.on("change:hovered", () => events.push("change:hovered"));
  scoped.on("change", () => events.push("change"));

  scoped.setLocal("hovered", "r1");
  assert.equal(scoped.get("hovered"), "r1");
  await Promise.resolve();
  assert.deepEqual(events, ["change:hovered", "change"]);
  scoped.setLocal("hovered", "r1");
  assert.equal(events.length, 2, "the same value fires nothing");
  scoped.save_changes();
  assert.deepEqual(saved, []);

  // A key set() marked is unmarked, even when the value doesn't move.
  scoped.set("hovered", "r2");
  scoped.setLocal("hovered", "r2");
  scoped.set("a", 2);
  scoped.save_changes();
  assert.deepEqual(saved, [{ a: 2 }]);
});
