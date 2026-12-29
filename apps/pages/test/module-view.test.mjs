// The one definition of a JavaScript view: what set_view takes, what is
// stored, what the frame gets and what an agent reads back.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { definitionAssets } from "@nteract/output-frame/schema";
import { dataTarget } from "@nteract/output-frame/data";
import { compileModuleView } from "../shared/module-view.ts";
import { viewDependencies } from "../shared/view-dependencies.ts";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import {
  checkView,
  readView,
  setView,
  validateViewOperation,
  viewGenesis,
  viewSummary,
} from "../model/view-doc.ts";
import { projectView } from "../viewer/view-store.ts";
import { anywidgetPlan, planChange } from "../viewer/module-view.ts";

const bind = (source_id, extra) => ({ source_id, ...extra });
const writer = { principal: "account:test", displayName: "Test", driver: "Agent" };
const id = "11111111-1111-4111-8111-111111111111";
const hashes = {
  code: "a".repeat(64),
  style: "b".repeat(64),
  binary: "c".repeat(64),
  config: "d".repeat(64),
};
const mediaTypes = new Map([
  [hashes.code, "text/javascript"],
  [hashes.style, "text/css"],
  [hashes.binary, "application/octet-stream"],
  [hashes.config, "application/json"],
]);
const sourcesDoc = A.change(sourcesGenesis(id), (draft) =>
  setSources(
    draft,
    Object.entries(hashes).map(([source_id, asset_id]) => ({
      op: "set_source",
      source_id,
      name: source_id,
      asset_id,
      source_revision: null,
    })),
    { by: writer, mediaTypes },
  ),
);
const operation = (fields) => ({ op: "set_view", view_id: "explorer", ...fields });
const full = {
  module: bind("code"),
  stylesheet: bind("style"),
  state: { threshold: 0.5, child: "anywidget:child" },
  data: {
    rows: bind("binary"),
    clip: bind("binary", { as: "bytes" }),
    config: bind("config", { revision: "1", as: "json" }),
  },
  imports: { controls: bind("code") },
  models: {
    child: {
      module: bind("code"),
      stylesheet: bind("style"),
      state: { count: 0 },
      data: { audioBytes: bind("binary", { as: "bytes" }) },
    },
  },
};

test("one flat operation defines a view, and a read returns the fields that wrote it", () => {
  const written = operation(full);
  const before = structuredClone(written);
  const doc = A.change(viewGenesis(id), (draft) =>
    setView(draft, written, { sourcesDoc, by: writer }),
  );
  assert.deepEqual(written, before, "validation does not rewrite the caller's operation");
  const stored = readView(doc, "explorer");
  assert.equal(stored.media_type, "application/vnd.nteract.module-view.v1+json");
  assert.deepEqual(stored.spec, full);
  assert.deepEqual(doc.data, {}, "the spec is the one home of a binding");
  const again = operation({ ...stored.spec, view_revision: "1" });
  assert.deepEqual(validateViewOperation(again).spec, stored.spec);
  assert.deepEqual(
    viewSummary(doc, "explorer").dependencies.map(({ role, location, source }) => [
      role,
      location,
      source.source_id,
    ]),
    [
      ["module", "module", "code"],
      ["stylesheet", "stylesheet", "style"],
      ["file", "data.rows", "binary"],
      ["file", "data.clip", "binary"],
      ["file", "data.config", "config"],
      ["import", "imports.controls", "code"],
      ["module", "models.child.module", "code"],
      ["stylesheet", "models.child.stylesheet", "style"],
      ["file", "models.child.data.audioBytes", "binary"],
    ],
  );
});

test("stored files bindings open and resave as data without touching the original view", () => {
  const doc = A.change(viewGenesis(id), (draft) => {
    setView(draft, operation(full), { sourcesDoc, by: writer });
    const legacy = structuredClone(full);
    for (const model of [legacy, legacy.models.child]) {
      model.files = model.data;
      delete model.data;
    }
    draft.spec = JSON.stringify(legacy);
  });
  const heads = A.getHeads(doc);
  const { view } = projectView("explorer", doc);
  assert.deepEqual(view.spec, full);
  assert.equal(viewSummary(doc, "explorer").dependencies.length, 9);
  const plan = anywidgetPlan(view, {
    resolve: ({ source_id, revision }) => ({
      asset_id: hashes[source_id],
      media_type: mediaTypes.get(hashes[source_id]),
      revision: revision ?? "2",
    }),
  });
  assert.equal(plan.versions["data/config"].revision, "1");
  assert.equal(plan.versions["models/child/data/audioBytes"].revision, "2");
  assert.deepEqual(A.getHeads(doc), heads);
  assert.ok(JSON.parse(doc.spec).files);
  const saved = A.change(doc, (draft) => {
    setView(draft, operation({ ...view.spec, view_revision: view.revision }), {
      sourcesDoc,
      by: writer,
    });
  });
  assert.deepEqual(JSON.parse(saved.spec), full);
});

test("the fields pick the format, and a view_type may only agree", () => {
  const spec = { mark: "bar", data: { values: [{ a: 1 }] } };
  const type = (fields) => validateViewOperation(operation(fields)).media_type;
  assert.match(type({ module: bind("code") }), /module-view/);
  assert.match(type({ module: bind("code"), spec: undefined }), /module-view/);
  assert.match(type({ module: bind("code"), view_type: "module" }), /module-view/);
  assert.match(type({ spec }), /vegalite/);
  assert.match(type({ spec, module: undefined }), /vegalite/);
  assert.match(type({ spec, view_type: "vega-lite" }), /vegalite/);
  for (const [fields, message] of [
    [{}, /needs module .* or spec/],
    [{ module: bind("code"), spec }, /not both/],
    [{ module: bind("code"), view_type: "vega-lite" }, /doesn't match module/],
    [{ spec, view_type: "module" }, /doesn't match spec/],
    [{ spec, view_type: "chart" }, /omit it/],
    [{ spec: { module: bind("code") }, view_type: "anywidget" }, /A widget is a JavaScript view/],
    [{ spec, state: { a: 1 } }, /state belongs to a JavaScript view/],
    [{ module: bind("code"), files: {} }, /uses data/],
    [{ module: bind("code"), attrs: {} }, /insert_node takes type and attrs/],
    [
      { module: bind("code"), models: { child: { module: bind("code"), files: {} } } },
      /models\.child uses data, not files/,
    ],
    [
      { media_type: "application/vnd.nteract.anywidget.v2+json", spec: { module: bind("code") } },
      /Unknown media_type/,
    ],
  ])
    assert.throws(
      () => validateViewOperation(operation(fields)),
      (error) => {
        assert.equal(error.code, "invalid_view");
        assert.match(error.message, message);
        return true;
      },
    );
});

test("a compiled view names assets and data as the frame takes them", () => {
  const compiled = compileModuleView(full);
  assert.equal(compiled.ok, true, compiled.error);
  const names = compiled.dependencies.map(({ name }) => name);
  assert.deepEqual(names, [
    "entry",
    "asset_1",
    "data/rows",
    "data/clip",
    "data/config",
    "import/controls",
    "entry",
    "asset_1",
    "models/child/data/audioBytes",
  ]);
  const { modules, stylesheets } = definitionAssets(compiled.definition);
  assert.deepEqual([...modules, ...stylesheets], ["entry", "asset_1"]);
  for (const name of names.filter((name) => name.includes("data/")))
    assert.ok(dataTarget(name), name);
});

test("a view refuses unsafe, ambiguous and unbounded definitions", () => {
  const module = bind("code");
  for (const [spec, message] of [
    [{ module: "code" }, /^module must be/],
    [{ module: { source_id: "code", url: "https://example.com" } }, /^module must be/],
    [{ module, stylesheet: "style" }, /^stylesheet must be/],
    [{ module, buffers: [] }, /does not take buffers/],
    [{ module, state: [] }, /^state must be/],
    [{ module, state: { constructor: 1 } }, /^state must be/],
    [{ module, data: null }, /^data must map/],
    [{ module, files: { y: bind("binary") } }, /does not take files/],
    [{ module, files: {}, data: {} }, /both files and data/],
    [{ module, data: { "1x": bind("binary") } }, /isn't a data name/],
    [{ module, data: { x: bind("binary", { as: "text" }) } }, /as "bytes" or "json"/],
    [{ module, data: { x: bind("binary", { path: ["a"] }) } }, /as "bytes" or "json"/],
    [{ module, state: { x: 1 }, data: { x: bind("binary") } }, /set the same model key/],
    [{ module, imports: { react: module } }, /unique bare name/],
    [{ module, models: { root: { module } } }, /not root/],
    [{ module, models: { child: { module, models: {} } } }, /models\.child does not take models/],
    [{ module, models: { child: { module, imports: {} } } }, /models\.child does not take imports/],
    [
      {
        module,
        models: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`m${i}`, { module }])),
      },
      /at most 31/,
    ],
    [
      {
        module,
        data: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`d${i}`, bind("binary")])),
      },
      /at most 32 data names/,
    ],
  ]) {
    const compiled = compileModuleView(spec);
    assert.equal(compiled.ok, false, JSON.stringify(spec));
    assert.match(compiled.error, message);
  }
});

test("the host checks each binding's source, retained pin and media type before it writes", () => {
  for (const [fields, code, message] of [
    [{ module: bind("binary") }, "invalid_view", /^module source.*text\/javascript/],
    [{ module: bind("code"), stylesheet: bind("code") }, "invalid_view", /^stylesheet.*text\/css/],
    [{ module: bind("missing") }, "unknown_source", /^module/],
    [{ module: bind("code", { revision: "9" }) }, "unknown_source_revision", /^module/],
    [
      { module: bind("code"), data: { x: bind("binary", { as: "json" }) } },
      "invalid_view",
      /^data\.x.*application\/json/,
    ],
    [
      { module: bind("code"), models: { child: { module: bind("binary") } } },
      "invalid_view",
      /^models\.child\.module/,
    ],
    [
      {
        module: bind("code"),
        models: { child: { module: bind("code"), data: { x: bind("missing") } } },
      },
      "unknown_source",
      /^models\.child\.data\.x/,
    ],
  ])
    assert.throws(
      () => checkView(undefined, operation(fields), { sourcesDoc }),
      (error) => error.code === code && message.test(error.message),
      JSON.stringify(fields),
    );
});

test("a followed module is new code; a followed data source, on any model, is a data change", () => {
  const spec = {
    module: bind("code"),
    data: { rows: bind("binary") },
    models: { child: { module: bind("code", { revision: "1" }), data: { rows: bind("binary") } } },
  };
  const view = {
    ...operation({}),
    media_type: "application/vnd.nteract.module-view.v1+json",
    spec,
  };
  assert.equal(viewDependencies(view).length, 4);
  const at = (code, binary) => ({
    resolve: ({ source_id, revision }) => {
      const version = revision ?? (source_id === "code" ? code : binary);
      return {
        asset_id: `${source_id}-${version}`,
        media_type: source_id === "code" ? "text/javascript" : "application/octet-stream",
        revision: version,
      };
    },
  });
  const before = anywidgetPlan(view, at("1", "1"));
  assert.deepEqual(planChange(before, anywidgetPlan(view, at("1", "2"))), {
    kind: "data",
    data: ["data/rows", "models/child/data/rows"],
    title: false,
  });
  const after = anywidgetPlan(view, at("2", "1"));
  assert.equal(planChange(before, after).kind, "remount");
  assert.equal(after.versions.entry.revision, "2");
  assert.equal(after.versions[after.definition.models.child.module].revision, "1");
});
