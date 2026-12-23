// @nteract/view: createRender, useModel, useHost, useModelState, and useData.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { Component, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import {
  createRender,
  useChannel,
  useData,
  useHost,
  useLocalState,
  useModel,
  useModelState,
} from "../shared/view-runtime.ts";

const { localModel } = await import(
  new URL("./anywidget.ts", import.meta.resolve("@nteract/output-frame/runtime"))
);

function mountDom(t) {
  const dom = new JSDOM("<!doctype html><main></main>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    dom.window.close();
  });
  return dom.window.document.querySelector("main");
}

const waitFor = async (predicate, label = "condition") => {
  for (let i = 0; i < 60; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error(`Timed out waiting for ${label}`);
};

function fakeFile({ mimeType, rows, table, json, text, bytes }) {
  return {
    name: "runs",
    mimeType,
    size: 16,
    byteLength: 16,
    read: async () => new Uint8Array(),
    arrayBuffer: async () => (bytes ?? new Uint8Array([1, 2, 3])).buffer,
    text: async () => text ?? "hello",
    json: async () => json ?? { ok: true },
    csv: async () => Object.assign([...(rows ?? [])], { columns: Object.keys(rows?.[0] ?? {}) }),
    parquet: async () =>
      table ?? {
        numRows: rows?.length ?? 0,
        numCols: Object.keys(rows?.[0] ?? {}).length,
        schema: {
          fields: Object.keys(rows?.[0] ?? {}).map((name) => ({
            name,
            type: { typeId: 5, kind: "string" },
            nullable: false,
          })),
        },
        toArray: () => [...(rows ?? [])],
        get: (i) => rows?.[i] ?? null,
        getChild: () => null,
        getChildAt: () => null,
        select: () => null,
        [Symbol.iterator]: function* () {
          yield* rows ?? [];
        },
      },
    slice: () => null,
  };
}

test("createRender mounts, exposes model/host, syncs useModelState, and unsubscribes on cleanup", async (t) => {
  const el = mountDom(t);
  const model = localModel({ threshold: 0.5 });
  let saved = 0;
  model.save_changes = () => {
    saved++;
  };
  const host = { getContext: () => ({ theme: "light" }) };
  let capturedSet;
  let capturedHost;
  let capturedModel;

  function Explorer() {
    capturedModel = useModel();
    capturedHost = useHost();
    const [min, setMin] = useModelState("threshold");
    capturedSet = setMin;
    return h("p", null, `min=${min}`);
  }

  const controller = new AbortController();
  const cleanup = await createRender(Explorer)({ model, el, signal: controller.signal, host });
  assert.equal(el.textContent, "min=0.5");

  assert.equal(capturedModel, model);
  assert.equal(capturedHost, host);
  await waitFor(() => model.listening("threshold"), "listener registered");

  // External model update re-renders in place.
  model.set("threshold", 0.75);
  await waitFor(() => el.textContent === "min=0.75", "external model update");

  // Setter updates model and calls save_changes().
  capturedSet((prev) => prev + 0.1);
  await waitFor(() => el.textContent === "min=0.85", "setter update");
  assert.equal(model.get("threshold"), 0.85);
  assert.equal(saved, 1);

  cleanup();
  cleanup(); // idempotent
  await waitFor(() => el.textContent === "", "unmount");
  await waitFor(() => !model.listening("threshold"), "listener removed");
});

test("createRender skips mounting when signal is already aborted", async (t) => {
  const el = mountDom(t);
  const model = localModel({});
  const controller = new AbortController();
  controller.abort();
  let rendered = false;
  const cleanup = await createRender(() => {
    rendered = true;
    return h("p", null, "nope");
  })({ model, el, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(rendered, false);
  assert.equal(el.textContent, "");
  cleanup();
});

test("useData suspends for FileObject, decodes Parquet/CSV/JSON, and updates on file swap", async (t) => {
  const el = mountDom(t);
  let resolveFirst;
  const firstCsv = fakeFile({ mimeType: "text/csv", rows: [] });
  firstCsv.csv = () =>
    new Promise((resolve) => {
      resolveFirst = () =>
        resolve(Object.assign([{ score: 0.4 }, { score: 0.9 }], { columns: ["score"] }));
    });
  const secondParquet = fakeFile({
    mimeType: "application/vnd.apache.parquet",
    rows: [{ score: 0.2 }, { score: 0.8 }, { score: 0.95 }],
  });
  const model = localModel({ runs: firstCsv, threshold: 0.5 });

  function Chart() {
    const runs = useData("runs");
    const [min] = useModelState("threshold");
    const kept = runs.filter((r) => r.score >= min);
    return h("output", null, `${kept.length}/${runs.length}:${runs.columns.join(",")}`);
  }

  let settled = false;
  const cleanupPromise = createRender(Chart)({ model, el, signal: new AbortController().signal });
  cleanupPromise.then(() => {
    settled = true;
  });
  await waitFor(() => el.textContent === "Loading…", "suspense fallback");
  assert.equal(settled, false, "render promise stays pending while useData is suspended");

  resolveFirst();
  const cleanup = await cleanupPromise;
  assert.equal(el.textContent, "1/2:score");
  await waitFor(() => model.listening("runs"), "listener registered after commit");

  // Swapping the bound file updates in place without remounting.
  model.set("runs", secondParquet);
  await waitFor(() => el.textContent === "2/3:score", "swapped parquet");

  cleanup();
  await waitFor(() => el.textContent === "", "unmount");
});

test("useData returns non-file values synchronously and honors explicit format overrides", async (t) => {
  const el = mountDom(t);
  const parquet = fakeFile({
    mimeType: "application/vnd.apache.parquet",
    rows: [{ a: 1 }, { a: 2 }],
  });
  const model = localModel({
    config: { title: "v1" },
    dataset: parquet,
  });

  function View() {
    const cfg = useData("config");
    const table = useData("dataset", "table");
    const file = useData("dataset", "file");
    return h("div", null, `${cfg.title}:${table.numRows}:${file.name}`);
  }

  const cleanup = await createRender(View)({ model, el, signal: new AbortController().signal });
  assert.equal(el.textContent, "v1:2:runs");

  model.set("config", { title: "v2" });
  await waitFor(() => el.textContent === "v2:2:runs", "updated value");

  cleanup();
  await waitFor(() => el.textContent === "", "unmount");
});

test("createRender supports default-export factory form, model/host props, and rejects on render error", async (t) => {
  const el = mountDom(t);
  const model = localModel({ label: "ok" });
  const host = { getContext: () => ({ theme: "dark" }) };

  // Called with no args as an AFM factory (`export default createRender(App)`).
  const fn = createRender(({ model: m, host: hst }) =>
    h("span", null, `${m.get("label")}:${hst.getContext().theme}`),
  );
  const factory = fn();
  assert.equal(typeof factory.render, "function");

  const cleanup = await factory.render({ model, el, signal: new AbortController().signal, host });
  assert.equal(el.textContent, "ok:dark");
  cleanup();
  await waitFor(() => el.textContent === "", "unmount");

  // Component errors reject the render promise cleanly instead of hanging.
  await assert.rejects(
    createRender(() => {
      throw Error("render-boom");
    })({ model, el, signal: new AbortController().signal }),
    /render-boom/,
  );
});

test("hooks throw a clear error outside createRender()", async (t) => {
  const el = mountDom(t);
  let caught;
  class Boundary extends Component {
    componentDidCatch(error) {
      caught = error;
    }
    render() {
      return caught ? null : this.props.children;
    }
  }
  function Bare() {
    useModel();
    return null;
  }
  const root = createRoot(el);
  root.render(h(Boundary, null, h(Bare)));
  await waitFor(() => caught !== undefined, "error boundary");
  assert.match(caught.message, /createRender/);
  root.unmount();
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("useData throws a clear error when called without an alias string", async (t) => {
  const el = mountDom(t);
  const model = localModel({ sales: [{ v: 1 }] });
  for (const badKey of [undefined, "", "   "]) {
    const child = el.ownerDocument.createElement("div");
    el.appendChild(child);
    await assert.rejects(
      createRender(() => {
        useData(badKey);
        return h("div");
      })({ model, el: child, signal: new AbortController().signal }),
      /useData\(alias\) requires a binding name string/,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test("useLocalState updates locally without calling save_changes(); useChannel calls save_changes()", async (t) => {
  const el = mountDom(t);
  const model = localModel({ hoveredId: null, cohort: "North" });
  let saved = 0;
  model.save_changes = () => {
    saved++;
  };
  let setHovered;
  let setCohort;

  function Panel() {
    const [hovered, _setHovered] = useLocalState("hoveredId");
    const [cohort, _setCohort] = useChannel("cohort");
    setHovered = _setHovered;
    setCohort = _setCohort;
    return h("p", null, `${cohort}:${hovered ?? "none"}`);
  }

  const cleanup = await createRender(Panel)({ model, el, signal: new AbortController().signal });
  await waitFor(() => el.textContent === "North:none", "initial render");

  setHovered("r1");
  await waitFor(() => el.textContent === "North:r1", "local hover update");
  assert.equal(saved, 0, "useLocalState must not call save_changes()");

  setCohort("West");
  await waitFor(() => el.textContent === "West:r1", "channel update");
  assert.equal(saved, 1, "useChannel calls save_changes()");

  cleanup();
  await waitFor(() => el.textContent === "", "unmount");
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("useLocalState leaves the key out of another key's save, and works on a model without setLocal", async (t) => {
  const el = mountDom(t);
  for (const withSetLocal of [true, false]) {
    const saved = [];
    const model = localModel({ hoveredId: null, cohort: "North" }, (patch) => saved.push(patch));
    if (!withSetLocal) delete model.setLocal;
    let setHovered;
    let setCohort;
    function Panel() {
      const [hovered, _setHovered] = useLocalState("hoveredId");
      const [cohort, _setCohort] = useModelState("cohort");
      setHovered = _setHovered;
      setCohort = _setCohort;
      return h("p", null, `${cohort}:${hovered ?? "none"}`);
    }
    const cleanup = await createRender(Panel)({ model, el, signal: new AbortController().signal });
    await waitFor(() => el.textContent === "North:none", "initial render");
    setHovered("r1");
    await waitFor(() => el.textContent === "North:r1", "local update");
    setCohort("West");
    await waitFor(() => el.textContent === "West:r1", "saved update");
    if (withSetLocal) assert.deepEqual(saved, [{ cohort: "West" }]);
    cleanup();
    await waitFor(() => el.textContent === "", "unmount");
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
});
