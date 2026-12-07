// The render report's reader: the exact shape the render page writes, its
// bounds, the writers' cut to those bounds, and the report's exact start tag
// in a serialized document. The render page's own writers are round-tripped
// through `renderReportIn` in viewer/render-page.test.mjs (every run),
// viewer/render-startup.test.mjs and viewer/render-route.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RENDER_REPORT_ID,
  RENDER_REPORT_LIMITS,
  parseRenderReport,
  renderReportIn,
  reportWithinLimits,
} from "./render-report.ts";

const report = (fields = {}) => ({
  version: 1,
  state: "settled",
  page_id: "11111111-1111-4111-8111-111111111111",
  view_id: null,
  theme: "light",
  error: null,
  widgets: [
    { kind: "view", id: "view-1", state: "drawn", message: "", height: 320 },
    { kind: "dataframe", id: "src-1", state: "failed", message: "Data unavailable", height: 40 },
    { kind: "diagram", id: "0", state: "blocked", message: "", height: 0 },
    { kind: "image", id: "asset-1", state: "waiting", message: "", height: 12.5 },
  ],
  document: { width: 1280, height: 2400 },
  ...fields,
});
const widget = (fields = {}) => ({
  kind: "view",
  id: "view-1",
  state: "drawn",
  message: "",
  height: 1,
  ...fields,
});

/** The bytes render-page.ts `writeReport` writes, as a browser serializes them. */
const written = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
const reportTag = (value, attributes = `type="application/json" id="${RENDER_REPORT_ID}"`) =>
  `<script ${attributes}>${written(value)}</script>`;
const page = (...body) =>
  `<!DOCTYPE html><html lang="en" data-render-state="settled"><head><title>Page</title>` +
  `<script type="module" src="/assets/main.js"></script></head><body><div id="root">` +
  `<main class="workspace document render-page"><article><h1>Title</h1></article></main></div>` +
  body.join("") +
  `</body></html>`;

test("a settled, a failed and a view report parse to equal fresh objects", () => {
  for (const value of [
    report(),
    report({
      state: "failed",
      widgets: [],
      error: { code: "render_timeout", message: "The Page didn't load in time." },
    }),
    report({ view_id: "view-1", theme: "dark", widgets: [widget()] }),
  ]) {
    const parsed = parseRenderReport(value);
    assert.deepEqual(parsed, value);
    assert.notEqual(parsed, value);
    assert.notEqual(parsed.widgets, value.widgets);
    assert.notEqual(parsed.document, value.document);
  }
});

test("each field wrong or missing is refused", () => {
  const without = (key) => {
    const value = report();
    delete value[key];
    return value;
  };
  const cases = {
    "not an object": "report",
    null: null,
    array: [report()],
    "extra field": report({ extra: true }),
    "version 2": report({ version: 2 }),
    'version "1"': report({ version: "1" }),
    "state loading": report({ state: "loading" }),
    "page_id number": report({ page_id: 1 }),
    "view_id number": report({ view_id: 1 }),
    "view_id missing": without("view_id"),
    "theme system": report({ theme: "system" }),
    "error string": report({ state: "failed", error: "boom" }),
    "error without message": report({ state: "failed", error: { code: "x" } }),
    "error with extra": report({
      state: "failed",
      error: { code: "x", message: "y", stack: "z" },
    }),
    "error code number": report({ state: "failed", error: { code: 1, message: "y" } }),
    "failed without an error": report({ state: "failed", error: null }),
    "settled with an error": report({ error: { code: "render_failed", message: "y" } }),
    "error missing": without("error"),
    "widgets object": report({ widgets: {} }),
    "widgets missing": without("widgets"),
    "widget kind": report({ widgets: [widget({ kind: "chart" })] }),
    "widget state": report({ widgets: [widget({ state: "settled" })] }),
    "widget id number": report({ widgets: [widget({ id: 1 })] }),
    "widget message null": report({ widgets: [widget({ message: null })] }),
    "widget height string": report({ widgets: [widget({ height: "1" })] }),
    "widget height negative": report({ widgets: [widget({ height: -1 })] }),
    "widget height infinite": report({ widgets: [widget({ height: Infinity })] }),
    "widget height NaN": report({ widgets: [widget({ height: NaN })] }),
    "widget extra field": report({ widgets: [{ ...widget(), renderer: "chart" }] }),
    "widget null": report({ widgets: [null] }),
    "document missing": without("document"),
    "document width string": report({ document: { width: "1", height: 1 } }),
    "document height infinite": report({ document: { width: 1, height: Infinity } }),
    "document extra": report({ document: { width: 1, height: 1, depth: 1 } }),
  };
  for (const key of Object.keys(report())) cases[`${key} missing`] ??= without(key);
  for (const [name, value] of Object.entries(cases))
    assert.equal(parseRenderReport(value), null, name);
});

test("bounds: widget count and string lengths", () => {
  const { widgets, id, message, widgetMessage } = RENDER_REPORT_LIMITS;
  const many = (count) => Array.from({ length: count }, (_, i) => widget({ id: String(i) }));
  assert.ok(parseRenderReport(report({ widgets: many(widgets) })));
  assert.equal(parseRenderReport(report({ widgets: many(widgets + 1) })), null);
  const long = (n) => "x".repeat(n);
  for (const [name, at, over] of [
    ["page_id", (n) => report({ page_id: long(n) }), id],
    ["view_id", (n) => report({ view_id: long(n) }), id],
    ["widget id", (n) => report({ widgets: [widget({ id: long(n) })] }), id],
    ["widget message", (n) => report({ widgets: [widget({ message: long(n) })] }), widgetMessage],
    ["error code", (n) => report({ state: "failed", error: { code: long(n), message: "" } }), id],
    [
      "error message",
      (n) => report({ state: "failed", error: { code: "x", message: long(n) } }),
      message,
    ],
  ]) {
    assert.ok(parseRenderReport(at(over)), `${name} at its bound`);
    assert.equal(parseRenderReport(at(over + 1)), null, `${name} past its bound`);
  }
});

test("the writers' cut keeps every report within the reader's bounds", () => {
  const long = (n) => "\u0001<".repeat(Math.ceil(n / 2)).slice(0, n);
  const widgets = (count) =>
    Array.from({ length: count }, (_, i) =>
      widget({ id: `${i}${long(300)}`, message: long(5000) }),
    );
  const cases = {
    "a 2,500-character thrown message": report({
      state: "failed",
      widgets: [],
      error: { code: "render_failed", message: long(2500) },
    }),
    "a 300-character code": report({
      state: "failed",
      widgets: [],
      error: { code: long(300), message: "x" },
    }),
    "1,001 widgets": report({ widgets: widgets(1001) }),
    "5,000 widgets": report({ widgets: widgets(5000) }),
    "a 5,000-character caption": report({ widgets: [widget({ message: long(5000) })] }),
    "a long Page and view id": report({ page_id: long(400), view_id: long(400) }),
  };
  for (const [name, value] of Object.entries(cases)) {
    const cut = reportWithinLimits(value);
    assert.deepEqual(parseRenderReport(cut), cut, name);
    const text = written(cut);
    assert.ok(text.length <= RENDER_REPORT_LIMITS.text, `${name}: ${text.length}`);
    assert.deepEqual(renderReportIn(page(reportTag(cut))), cut, name);
  }
  const kept = reportWithinLimits(cases["5,000 widgets"]).widgets;
  assert.equal(kept.length, RENDER_REPORT_LIMITS.widgets);
  assert.equal(kept[0].id.slice(0, 1), "0", "the first widgets are kept, in order");
  // A report within the limits is written unchanged, byte for byte.
  for (const value of [report(), report({ view_id: "v1", theme: "dark" })])
    assert.equal(written(reportWithinLimits(value)), written(value));
});

test("the largest report the limits allow fits the text bound", () => {
  const { id, message, widgetMessage, widgets, text } = RENDER_REPORT_LIMITS;
  const escaped = (n) => "\u0001".repeat(n);
  const largest = report({
    state: "failed",
    page_id: escaped(id),
    view_id: escaped(id),
    error: { code: escaped(id), message: escaped(message) },
    widgets: Array.from({ length: widgets }, () =>
      widget({
        kind: "dataframe",
        state: "blocked",
        id: escaped(id),
        message: escaped(widgetMessage),
        height: Number.MAX_VALUE,
      }),
    ),
    document: { width: Number.MAX_VALUE, height: Number.MAX_VALUE },
  });
  const length = written(largest).length;
  assert.ok(length < text, `${length} < ${text}`);
  assert.deepEqual(renderReportIn(page(reportTag(largest))), largest);
});

test("text over the bound is refused before it is parsed", () => {
  // JSON allows whitespace between tokens: this text is a valid report.
  const json = written(report());
  const fits = `${" ".repeat(RENDER_REPORT_LIMITS.text - json.length)}${json}`;
  const tag = (text) => `<script type="application/json" id="${RENDER_REPORT_ID}">${text}</script>`;
  assert.deepEqual(renderReportIn(page(tag(fits))), report(), "at the bound");
  assert.equal(renderReportIn(page(tag(` ${fits}`))), null, "one character past it");
});

test("the report is read with either attribute order, and with later elements after it", () => {
  const value = report();
  assert.deepEqual(renderReportIn(page(reportTag(value))), value, "type, then id");
  assert.deepEqual(
    renderReportIn(page(reportTag(value, `id="${RENDER_REPORT_ID}" type="application/json"`))),
    value,
    "id, then type",
  );
  assert.deepEqual(
    renderReportIn(page(reportTag(value), "<div id=after></div><script>1</script>")),
    value,
    "later elements",
  );
});

test("`<` escaped in messages comes back as `<`", () => {
  const value = report({
    state: "failed",
    widgets: [],
    error: { code: "render_failed", message: "</script><script id=x>alert(1)</script>" },
  });
  const html = page(reportTag(value));
  assert.doesNotMatch(html.slice(html.indexOf(RENDER_REPORT_ID)), /<\/script><script/);
  assert.deepEqual(renderReportIn(html), value);
});

test("any other spelling of the start tag is not the report", () => {
  const value = report();
  for (const attributes of [
    `type='application/json' id='${RENDER_REPORT_ID}'`,
    `TYPE="application/json" ID="${RENDER_REPORT_ID}"`,
    `type="application/json" id="${RENDER_REPORT_ID}" nonce="x"`,
    `type="application/json"  id="${RENDER_REPORT_ID}"`,
    `id="${RENDER_REPORT_ID}"`,
    `type="text/javascript" id="${RENDER_REPORT_ID}"`,
  ])
    assert.equal(renderReportIn(page(reportTag(value, attributes))), null, attributes);
  assert.equal(
    renderReportIn(
      page(`<SCRIPT type="application/json" id="${RENDER_REPORT_ID}">${written(value)}</script>`),
    ),
    null,
    "uppercase tag name",
  );
  assert.equal(
    renderReportIn(page(`<div id="${RENDER_REPORT_ID}">${written(value)}</div>`)),
    null,
    "a div",
  );
});

test("no tag, no end tag, a `<` in the text, or text that is not a report is null", () => {
  const value = report();
  const open = `<script type="application/json" id="${RENDER_REPORT_ID}">`;
  assert.equal(renderReportIn(page()), null, "none");
  assert.equal(renderReportIn(""), null, "empty");
  assert.equal(renderReportIn(`${page()}${open}${written(value)}`), null, "no end tag");
  assert.equal(
    renderReportIn(`${page()}${open}${written(value)} `),
    null,
    "no end tag, text after",
  );
  assert.equal(
    renderReportIn(page(`${open}${JSON.stringify(report({ page_id: "a<b" }))}</script>`)),
    null,
    "a raw `<`",
  );
  assert.equal(renderReportIn(page(`${open}{"version":</script>`)), null, "unterminated JSON");
  assert.equal(renderReportIn(page(reportTag({ ...value, version: 2 }))), null, "not a report");
});

test("the tag earlier in raw text or as an earlier element yields to the last, real one", () => {
  const value = report();
  const forged = reportTag(report({ page_id: "forged" }));
  for (const [name, earlier] of [
    ["a style's raw text", `<style>p::before { content: '${forged}'; }</style>`],
    ["a comment", `<!-- ${forged} -->`],
    ["an earlier real script element", forged],
    [
      "an earlier element in the other attribute order",
      reportTag(report({ page_id: "forged" }), `id="${RENDER_REPORT_ID}" type="application/json"`),
    ],
  ])
    assert.deepEqual(renderReportIn(page(earlier, reportTag(value))), value, name);
  const idFirst = reportTag(value, `id="${RENDER_REPORT_ID}" type="application/json"`);
  assert.deepEqual(
    renderReportIn(page(forged, idFirst)),
    value,
    "the last tag wins across the two attribute orders",
  );
});

test("the tag as escaped text or inside an attribute value is not a tag", () => {
  const forged = written(report({ page_id: "forged" }));
  for (const [name, body] of [
    [
      "escaped text",
      `<p>&lt;script type="application/json" id="${RENDER_REPORT_ID}"&gt;${forged}&lt;/script&gt;</p>`,
    ],
    [
      "an attribute value",
      `<p title="<script type=&quot;application/json&quot; id=&quot;${RENDER_REPORT_ID}&quot;>${forged.replaceAll('"', "&quot;")}</script>">x</p>`,
    ],
  ])
    assert.equal(renderReportIn(page(body)), null, name);
});

test("a forged element with no real report is read: the wait selector, not the reader, shows the page wrote its report", () => {
  const forged = report({ page_id: "forged" });
  assert.deepEqual(renderReportIn(page(reportTag(forged), "<p>more Page content</p>")), forged);
});
