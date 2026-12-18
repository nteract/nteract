// A view's own document (model/view-doc.ts) and the spec check its write
// runs (shared/view-spec.ts). The host contract is worker/views.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  checkView,
  readView,
  setView,
  validateViewOperation,
  viewGenesis,
  viewSummary,
} from "./view-doc.ts";
import { setSources, sourcesGenesis } from "./sources-doc.ts";
import { checkChartSpec } from "../shared/chart-spec.ts";
import { VIEW_SPEC_MAX_BYTES, checkViewSpec } from "../shared/view-spec.ts";

const uuid = "11111111-1111-4111-8111-111111111111";
const by = { principal: "account:a", displayName: "A", driver: "Agent" };
const SPEC = { data: { name: "usage" }, mark: "bar", encoding: { x: { field: "day" } } };
const op = (fields = {}) => ({
  op: "set_view",
  view_id: "daily",
  title: "Daily",
  media_type: "application/vnd.vegalite.v6+json",
  spec: SPEC,
  data: { usage: { source_id: "usage" } },
  view_revision: null,
  ...fields,
});
/** A sources document whose `usage` source has revisions "1" to `count`. */
function sources(count = 2) {
  let doc = sourcesGenesis("22222222-2222-4222-8222-222222222222");
  for (let n = 1; n <= count; n++)
    doc = A.change(doc, (draft) =>
      setSources(
        draft,
        [
          {
            op: "set_source",
            source_id: "usage",
            name: "Usage",
            asset_id: String(n % 10).repeat(64),
            source_revision: n === 1 ? null : String(n - 1),
          },
        ],
        {
          mediaTypes: new Map([[String(n % 10).repeat(64), "application/vnd.apache.parquet"]]),
          by,
        },
      ),
    );
  return doc;
}

test("a view's genesis is fixed by its id and holds no view", () => {
  const [a, b] = [viewGenesis(uuid), viewGenesis(uuid)];
  assert.deepEqual(A.getHeads(a), A.getHeads(b));
  assert.equal(readView(a, "daily"), undefined);
  assert.equal(viewSummary(a, "daily"), undefined);
  assert.throws(() => viewGenesis("not-a-uuid"));
});

test("setView writes the view, mints revisions and replaces the spec as text", () => {
  const sourcesDoc = sources();
  let doc = A.change(viewGenesis(uuid), (draft) => {
    assert.deepEqual(setView(draft, op(), { sourcesDoc, by }), {
      op: "set_view",
      view_id: "daily",
      view_revision: "1",
    });
  });
  assert.deepEqual(viewSummary(doc, "daily"), {
    view_id: "daily",
    title: "Daily",
    media_type: "application/vnd.vegalite.v6+json",
    revision: "1",
    data: { usage: { source_id: "usage" } },
  });
  assert.deepEqual(readView(doc, "daily").spec, SPEC);
  const before = A.getHeads(doc);
  const spec = { ...SPEC, mark: "line" };
  doc = A.change(doc, (draft) =>
    setView(
      draft,
      op({ spec, view_revision: "1", data: { usage: { source_id: "usage", revision: "1" } } }),
      {
        sourcesDoc,
        by,
      },
    ),
  );
  const view = readView(doc, "daily");
  assert.equal(view.revision, "2");
  assert.deepEqual(view.spec, spec);
  assert.deepEqual(view.data, { usage: { source_id: "usage", revision: "1" } });
  // The spec is edited in place: the patch splices text rather than setting
  // a new value.
  const patches = A.diff(doc, before, A.getHeads(doc));
  assert.ok(patches.some((patch) => patch.action === "splice" && patch.path[0] === "spec"));
  assert.ok(!patches.some((patch) => patch.action === "put" && patch.path[0] === "spec"));
});

test("a padded title is stored and read trimmed, and a stored title is bounded before any trim", () => {
  const sourcesDoc = sources();
  const doc = A.change(viewGenesis(uuid), (draft) =>
    setView(draft, op({ title: "  Daily  " }), { sourcesDoc, by }),
  );
  assert.equal(doc.title, "Daily");
  assert.equal(readView(doc, "daily").title, "Daily");

  const stored = (title) =>
    A.change(A.clone(doc), (draft) => {
      draft.title = title;
    });
  // A record the writer never stores: its trimmed text is what a reader sees.
  assert.equal(readView(stored(" Daily "), "daily").title, "Daily");
  assert.equal(readView(stored(`D${" ".repeat(199)}`), "daily").title, "D");
  for (const title of [`D${" ".repeat(200)}`, `D${" ".repeat(10_000)}`, "   "])
    assert.throws(() => readView(stored(title), "daily"), { code: "invalid_view" });
});

test("checkView refuses unknown sources, unheld pinned revisions and stale revisions", () => {
  const sourcesDoc = sources(2);
  const refusal = (fields, doc) => {
    try {
      checkView(doc, op(fields), { sourcesDoc });
    } catch (error) {
      return error.code;
    }
    return null;
  };
  assert.equal(refusal({}), null);
  assert.equal(refusal({ data: { usage: { source_id: "usage", revision: "2" } } }), null);
  assert.equal(refusal({ data: { usage: { source_id: "nope" } } }), "unknown_source");
  assert.equal(
    refusal({ data: { usage: { source_id: "usage", revision: "3" } } }),
    "unknown_source_revision",
  );
  assert.equal(refusal({ view_revision: "1" }), "view_not_found");
  const doc = A.change(viewGenesis(uuid), (draft) => setView(draft, op(), { sourcesDoc, by }));
  assert.equal(refusal({}, doc), "stale_view");
  assert.equal(refusal({ view_revision: "2" }, doc), "stale_view");
  assert.equal(refusal({ view_revision: "1" }, doc), null);
  // No sources document at all: every binding is unknown.
  assert.throws(
    () => checkView(undefined, op(), {}),
    (error) => error.code === "unknown_source",
  );
});

test("a Vega-Lite view may bind a CSV source", () => {
  const csvId = "c".repeat(64);
  const sourcesDoc = A.change(sourcesGenesis("33333333-3333-4333-8333-333333333333"), (draft) =>
    setSources(
      draft,
      [
        {
          op: "set_source",
          source_id: "usage",
          name: "Usage",
          asset_id: csvId,
          source_revision: null,
        },
      ],
      { mediaTypes: new Map([[csvId, "text/csv"]]), by },
    ),
  );
  const doc = A.change(viewGenesis(uuid), (draft) => setView(draft, op(), { sourcesDoc, by }));
  assert.deepEqual(readView(doc, "daily").data, { usage: { source_id: "usage" } });
});

test("a pinned revision the source's history dropped can't be bound", () => {
  // The history keeps the newest 50 states.
  const sourcesDoc = sources(52);
  assert.throws(
    () =>
      checkView(undefined, op({ data: { usage: { source_id: "usage", revision: "2" } } }), {
        sourcesDoc,
      }),
    (error) => error.code === "unknown_source_revision",
  );
  assert.doesNotThrow(() =>
    checkView(undefined, op({ data: { usage: { source_id: "usage", revision: "3" } } }), {
      sourcesDoc,
    }),
  );
});

test("checkViewSpec runs checkChartSpec and its refusal reaches the caller as it is", () => {
  const data = { usage: { source_id: "usage" } };
  assert.deepEqual(checkViewSpec(SPEC, data), { ok: true, names: ["usage"] });
  for (const spec of [
    { ...SPEC, data: { url: "https://example.com/x.json" } },
    { ...SPEC, data: { values: [{ a: 1 }] } },
    { ...SPEC, $schema: "https://vega.github.io/schema/vega/v5.json" },
  ]) {
    const chart = checkChartSpec(spec, { datasets: ["usage"] });
    assert.equal(chart.ok, false);
    assert.deepEqual(checkViewSpec(spec, data), chart);
  }
  // Interactive params and bindings are admitted now that charts run in the output frame.
  assert.deepEqual(
    checkViewSpec(
      {
        ...SPEC,
        params: [{ name: "picked", select: "point", bind: "legend" }],
      },
      data,
    ),
    { ok: true, names: ["usage"] },
  );
  // A name the spec reads that data lacks.
  assert.deepEqual(checkViewSpec(SPEC, { other: { source_id: "usage" } }), {
    ok: false,
    error: 'The spec reads "usage", but data doesn\'t map it to a source.',
  });
  // Without data, the spec alone.
  assert.deepEqual(checkViewSpec(SPEC), { ok: true, names: ["usage"] });
  // A name data binds that the spec doesn't read.
  assert.deepEqual(checkViewSpec(SPEC, { ...data, extra: { source_id: "usage" } }), {
    ok: false,
    error: 'data names "extra", but the spec doesn\'t read it.',
  });
  assert.equal(checkViewSpec([], data).ok, false);
  assert.equal(checkViewSpec("{}", data).ok, false);
  const huge = { ...SPEC, description: "x".repeat(VIEW_SPEC_MAX_BYTES) };
  assert.deepEqual(checkViewSpec(huge, data), {
    ok: false,
    error: "spec must be 64 KiB or smaller.",
  });
});

test("a set_view refusal names the field it is about and the rule it broke", () => {
  const message = (fields) => {
    try {
      validateViewOperation(op(fields));
    } catch (error) {
      assert.equal(error.code, "invalid_view");
      return error.message;
    }
    assert.fail(`expected a refusal for ${JSON.stringify(fields)}`);
  };
  // A spec that can't draw is the problem, whatever data holds.
  for (const data of [{}, null, undefined, { usage: { source_id: "usage" } }]) {
    assert.equal(
      message({ spec: { ...SPEC, data: { url: "https://example.com/x.json" } }, data }),
      "A chart can't load data from a URL (at data).",
    );
    assert.equal(
      message({ spec: { ...SPEC, data: { values: null } }, data }),
      "A chart's inline data.values must not be null (at data.values).",
    );
    assert.equal(
      message({ spec: { ...SPEC, $schema: "https://vega.github.io/schema/vega/v5.json" }, data }),
      "Only Vega-Lite specs are supported.",
    );
  }
  // Inline data.values needs no data binding map (and rejects unused bindings).
  const inlineOp = validateViewOperation({
    op: "set_view",
    view_id: "summary",
    view_type: "vega-lite",
    spec: { ...SPEC, data: { values: [{ day: "Mon", count: 3 }] } },
  });
  assert.deepEqual(inlineOp.data, {});
  assert.equal(
    message({
      spec: { ...SPEC, data: { values: [{ day: "Mon", count: 3 }] } },
      data: { usage: { source_id: "usage" } },
    }),
    'data names "usage", but the spec doesn\'t read it.',
  );
  // Empty data names what the spec reads.
  assert.equal(
    message({ data: {} }),
    'data must map each data name the spec reads ("usage") to a source: {"usage": {"source_id": "<source_id>"}}',
  );
  // A binding without a source_id says so, and never prints "undefined".
  assert.equal(
    message({ data: { usage: {} } }),
    "data.usage needs a source_id: a source this Page holds",
  );
  assert.equal(
    message({ data: { usage: { source_id: 7 } } }),
    "data.usage.source_id must be a string matching ^[a-z][a-z0-9_-]{0,63}$",
  );
  for (const fields of [{ data: { usage: {} } }, { data: { usage: { source_id: null } } }])
    assert.doesNotMatch(message(fields), /undefined|null/);
  assert.equal(
    message({ data: { other: { source_id: "usage" } } }),
    'The spec reads "usage", but data doesn\'t map it to a source.',
  );
});

test("a refusal prints a spec's data names bounded and escaped, on one line", () => {
  const message = (fields) => {
    try {
      validateViewOperation(op(fields));
    } catch (error) {
      return error.message;
    }
    assert.fail("expected a refusal");
  };
  const long = "a".repeat(60_000);
  const odd = 'say "hi"\nthen';
  const bounded = (text) => {
    assert.doesNotMatch(text, /\n/);
    assert.ok(text.length < 400, `${text.length} characters`);
  };
  for (const name of [long, odd]) {
    const spec = { data: { name }, mark: "bar" };
    const empty = message({ spec, data: {} });
    bounded(empty);
    // The example's key is a JSON string.
    const key = JSON.stringify(name.slice(0, 64));
    assert.ok(empty.includes(`{${key}: {"source_id": "<source_id>"}}`), empty);
    bounded(message({ spec, data: { usage: { source_id: "usage" } } }));
    bounded(message({ data: { usage: { source_id: "usage" }, [name]: { source_id: "usage" } } }));
    bounded(checkViewSpec(spec, { usage: { source_id: "usage" } }).error);
    bounded(checkViewSpec(SPEC, { usage: { source_id: "usage" }, [name]: {} }).error);
  }
  assert.equal(
    message({
      spec: { data: { name: odd }, mark: "bar" },
      data: { usage: { source_id: "usage" } },
    }),
    'The spec reads "say \\"hi\\"\\nthen", but data doesn\'t map it to a source.',
  );
  // At most eight names, then a count.
  const spec = {
    layer: Array.from({ length: 12 }, (_, i) => ({ data: { name: `d${i}` }, mark: "bar" })),
  };
  const many = message({ spec, data: {} });
  bounded(many);
  assert.match(many, /"d7" and 4 more\)/);
});

test("module set_view names stray node fields together without repeating their values", () => {
  const operation = {
    op: "set_view",
    view_id: "private_view",
    view_type: "module",
    module: { source_id: "private_entry" },
  };
  const type = "private_type";
  const attrs = { title: "private_title" };
  for (const [extra, fields] of [
    [{ type }, "type"],
    [{ attrs }, "attrs"],
    [{ type, attrs }, "type and attrs"],
    [{ attrs, type }, "type and attrs"],
  ]) {
    assert.throws(
      () => validateViewOperation({ ...operation, ...extra }),
      (error) => {
        assert.equal(error.code, "invalid_view");
        assert.equal(error.status, 400);
        assert.ok(error.message.startsWith(`Remove ${fields} from set_view.`), error.message);
        assert.doesNotMatch(error.message, /private_/);
        return true;
      },
    );
  }
  assert.deepEqual(validateViewOperation(operation).spec, { module: operation.module });
  assert.throws(() => validateViewOperation({ ...operation, extra: true }), {
    code: "invalid_view",
    message: "set_view does not take extra",
  });
  assert.throws(() => validateViewOperation(op({ attrs })), {
    code: "invalid_view",
    message: "set_view does not take attrs",
  });
  assert.throws(() => validateViewOperation({ ...operation, type, spec: {} }), {
    code: "invalid_view",
    message: "A module view takes module, data and imports.",
  });
});

test("module authoring binds an entry, ranged files and JavaScript aliases in one view", () => {
  const operation = {
    op: "set_view",
    view_id: "daily",
    title: "Daily",
    view_type: "module",
    view_revision: null,
    module: { source_id: "entry" },
    data: { sales: { source_id: "usage" } },
    imports: { controls: { source_id: "entry", revision: "1" } },
  };
  const normalized = validateViewOperation(operation);
  assert.deepEqual(normalized.spec, {
    module: operation.module,
    files: operation.data,
    imports: operation.imports,
  });
  for (const invalid of [
    { imports: { react: { source_id: "entry" } } },
    { imports: { controls: { source_id: "entry", revision: "0" } } },
    { module: { source_id: "../outside" } },
    { spec: {} },
    { media_type: "text/javascript" },
    { view_type: "__proto__" },
  ])
    assert.throws(() => validateViewOperation({ ...operation, ...invalid }), {
      code: "invalid_view",
    });
});

test("every save of an executable view records the host's current catalog", () => {
  const first = "a".repeat(64),
    next = "b".repeat(64);
  const js = "c".repeat(64);
  const sourcesDoc = A.change(sources(), (draft) =>
    setSources(
      draft,
      [
        {
          op: "set_source",
          source_id: "entry",
          name: "Entry",
          source_revision: null,
          asset_id: js,
        },
      ],
      { by, mediaTypes: new Map([[js, "text/javascript"]]) },
    ),
  );
  for (const media_type of [
    "application/vnd.nteract.module-view.v1+json",
    "application/vnd.nteract.anywidget.v2+json",
  ]) {
    const create = {
      op: "set_view",
      view_id: "daily",
      title: "Daily",
      media_type,
      spec: { module: { source_id: "entry" } },
      view_revision: null,
    };
    const write = (doc, operation, catalogRevision) =>
      A.change(doc, (draft) => setView(draft, operation, { sourcesDoc, by, catalogRevision }));
    const doc = A.change(viewGenesis(uuid), (draft) => {
      const edit = setView(draft, create, { sourcesDoc, by, catalogRevision: first });
      assert.equal(edit.catalog_revision, first);
    });
    assert.equal(readView(doc, "daily").catalog_revision, first);
    assert.equal(viewSummary(doc, "daily").catalog_revision, first);
    const edit = { ...create, title: "Updated", view_revision: "1" };
    // A save on a host with another catalog moves the view to it.
    let receipt;
    const renamed = A.change(doc, (draft) => {
      receipt = setView(draft, edit, { sourcesDoc, by, catalogRevision: next });
    });
    assert.equal(receipt.catalog_revision, next);
    assert.equal(readView(renamed, "daily").catalog_revision, next);
    // A save on the same host leaves the recorded catalog as it is.
    const again = write(renamed, { ...edit, title: "Again", view_revision: "2" }, next);
    assert.equal(readView(again, "daily").catalog_revision, next);
    assert.deepEqual(A.getChanges(renamed, again).length, 1);
    assert.throws(
      () => validateViewOperation({ ...create, catalog_revision: next }),
      /does not take/,
    );
    // A view saved where no catalog was recorded takes one on its next save.
    const legacy = write(viewGenesis(uuid), create, null);
    assert.equal(readView(legacy, "daily").catalog_revision, undefined);
    assert.equal(readView(write(legacy, edit, next), "daily").catalog_revision, next);
    const chart = write(again, op({ view_revision: "3" }), next);
    assert.equal(readView(chart, "daily").catalog_revision, undefined);
  }
});

test("a source named widget-imports has no say in the catalog an executable view records", () => {
  const catalog = "a".repeat(64);
  const [js, bytes] = ["c".repeat(64), "d".repeat(64)];
  const sourcesDoc = A.change(sourcesGenesis("22222222-2222-4222-8222-222222222222"), (draft) =>
    setSources(
      draft,
      [
        {
          op: "set_source",
          source_id: "entry",
          name: "Entry",
          source_revision: null,
          asset_id: js,
        },
        {
          op: "set_source",
          source_id: "widget-imports",
          name: "Imports",
          source_revision: null,
          asset_id: bytes,
        },
      ],
      {
        by,
        mediaTypes: new Map([
          [js, "text/javascript"],
          [bytes, "application/octet-stream"],
        ]),
      },
    ),
  );
  const doc = A.change(viewGenesis(uuid), (draft) => {
    const edit = setView(
      draft,
      {
        op: "set_view",
        view_id: "daily",
        title: "Daily",
        view_type: "module",
        module: { source_id: "entry" },
        view_revision: null,
      },
      { sourcesDoc, by, catalogRevision: catalog },
    );
    assert.equal(edit.catalog_revision, catalog);
  });
  assert.equal(readView(doc, "daily").catalog_revision, catalog);
});

test("set_view defaults omitted title, treats omitted view_revision as create-only, and hints on name/type", () => {
  assert.throws(() => validateViewOperation(op({ name: "Daily" })), {
    code: "invalid_view",
    message: "set_view uses title, not name",
  });
  assert.throws(() => validateViewOperation(op({ type: "module" })), {
    code: "invalid_view",
    message: "set_view uses view_type (module, anywidget, or vega-lite), not type",
  });
  const sourcesDoc = sources();
  const minimal = {
    op: "set_view",
    view_id: "daily",
    view_type: "vega-lite",
    spec: SPEC,
    data: { usage: { source_id: "usage" } },
  };
  let doc = A.change(viewGenesis(uuid), (draft) => {
    setView(draft, minimal, { sourcesDoc, by });
  });
  assert.equal(readView(doc, "daily").title, "daily");
  assert.equal(readView(doc, "daily").revision, "1");
  // Omitting view_revision on an existing view refuses with stale_view.
  assert.throws(
    () => checkView(doc, minimal, { sourcesDoc }),
    (error) =>
      error.code === "stale_view" && error.status === 409 && error.details.view_revision === "1",
  );
  // Updating with a title, then updating again omitting title preserves the title.
  doc = A.change(doc, (draft) => {
    setView(draft, { ...minimal, title: "Daily usage", view_revision: "1" }, { sourcesDoc, by });
  });
  doc = A.change(doc, (draft) => {
    setView(draft, { ...minimal, view_revision: "2" }, { sourcesDoc, by });
  });
  assert.equal(readView(doc, "daily").title, "Daily usage");
  assert.equal(readView(doc, "daily").revision, "3");
});
