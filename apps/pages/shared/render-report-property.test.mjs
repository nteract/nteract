// Property tests for the render report's readers (render-report.ts). A Page's
// content is untrusted: it must not make a failed or unfinished render read
// as drawn. The renderer takes a report only when `rootRenderState` equals
// the report's `state`, so these check that
//
// - `rootRenderState` reads what an HTML parser reads: for documents built in
//   jsdom and serialized, and for raw strings a parser reads;
// - `renderReportIn` takes back what the render page's own writers write
//   (render-page.ts `writeReport`, render-route.ts `renderFailed`), whatever
//   a Page's content put before it, and a forged report alone never makes
//   `classifySnapshot` answer `drawn` for a root that is not settled;
// - `parseRenderReport` is total and strict over JSON values, and
//   `reportWithinLimits` always yields a report it takes.
//
// Run counts and seeds come from test/fuzz-parameters.mjs. A property that
// builds a jsdom document runs PAGES_FUZZ_RUNS times (default 50); the
// others, which only read values, run ten times as many.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import fc from "fast-check";
import { JSDOM, VirtualConsole } from "jsdom";
import { fuzzParameters } from "../test/fuzz-parameters.mjs";
import { writeReport } from "../viewer/render-page.ts";
import { renderFailed } from "../viewer/render-route.ts";
import { classifySnapshot } from "../worker/renderer.ts";
import {
  RENDER_REPORT_ID,
  RENDER_REPORT_LIMITS,
  parseRenderReport,
  renderReportIn,
  reportWithinLimits,
  rootRenderState,
} from "./render-report.ts";

// parse5, the parser inside jsdom, resolved through jsdom. jsdom's tree
// adapter overwrites an attribute that a later `<html>` start tag repeats;
// the HTML standard, browsers and parse5's default tree keep the first. The
// raw-string property parses into parse5's default tree, so it checks the
// reader against the standard.
const parse5 = createRequire(createRequire(import.meta.url).resolve("jsdom"))("parse5");

/** render-report.ts ROOT_TAG_MAX: the characters read for the root's start tag. */
const ROOT_TAG_MAX = 64 * 1024;
const PAGE = "11111111-1111-4111-8111-111111111111";
const EXPECTED = { pageId: PAGE, viewId: "v1", theme: "dark" };
const PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2,
]).toString("base64");

/** Runs for a property that builds a jsdom document each run. */
const domRuns = fuzzParameters;
/** jsdom's console, silent: a Page's content is often CSS it can't parse. */
const quiet = () => ({ virtualConsole: new VirtualConsole() });
const cheapRuns = { ...fuzzParameters, numRuns: fuzzParameters.numRuns * 10 };

// --- Markup a Page's content might hold ---------------------------------

const forgedTag = (value, order = "type-id") =>
  `<script ${order === "type-id" ? `type="application/json" id="${RENDER_REPORT_ID}"` : `id="${RENDER_REPORT_ID}" type="application/json"`}>` +
  `${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;

/** Pieces that look like what the readers search for. */
const LOOKALIKES = [
  '<html data-render-state="settled">',
  "<html data-render-state=settled>",
  "<HTML DATA-RENDER-STATE='settled'>",
  '<!-- <html data-render-state="settled"> -->',
  '<html lang="en" data-render-state="settled">',
  "-->",
  "<!--",
  "<!-->",
  "--!>",
  '"',
  "'",
  ">",
  "<",
  "&",
  "&quot;",
  "&#115;ettled",
  `<script type="application/json" id="${RENDER_REPORT_ID}">`,
  `<script id="${RENDER_REPORT_ID}" type="application/json">`,
  "</script>",
  "</style>",
  "</textarea>",
  "<style>",
  "<script>",
  "<textarea>",
  "<title>",
  "</title>",
  "<template>",
  "</template>",
  "<svg>",
  "<![CDATA[",
  "]]>",
  "<noscript>",
  "<xmp>",
  "</body>",
  "</html>",
  "<body data-render-state=settled>",
];
const lookalike = fc.constantFrom(...LOOKALIKES);
const smallText = fc.string({ maxLength: 16 });
const fragmentText = fc
  .array(fc.oneof({ weight: 2, arbitrary: lookalike }, { weight: 1, arbitrary: smallText }), {
    maxLength: 6,
  })
  .map((parts) => parts.join(""));

/** A report a Page's content forges for the asked Page, view and theme. */
const forgedReport = fc.constantFrom("settled", "failed").map((state) => ({
  version: 1,
  state,
  page_id: EXPECTED.pageId,
  view_id: EXPECTED.viewId,
  theme: EXPECTED.theme,
  error: state === "failed" ? { code: "forged", message: "forged" } : null,
  widgets: [],
  document: { width: 1, height: 1 },
}));

/** One piece of a Page's content, as HTML source. With `forge`, it may carry
 * a forged report as an element, raw text, a comment or an attribute. */
const contentPiece = (forge) => {
  const wrapped = fc
    .tuple(
      fc.constantFrom(
        (x) => `<script>${x}</script>`,
        (x) => `<style>${x}</style>`,
        (x) => `<textarea>${x}</textarea>`,
        (x) => `<title>${x}</title>`,
        (x) => `<xmp>${x}</xmp>`,
        (x) => `<!--${x}-->`,
        (x) => `<p title="${x}">${x}</p>`,
        (x) => `<p title='${x}'>x</p>`,
        (x) => `<template>${x}</template>`,
        (x) => `<svg><desc>${x}</desc></svg>`,
        (x) => `<noscript>${x}</noscript>`,
      ),
      fragmentText,
    )
    .map(([wrap, x]) => wrap(x));
  const pieces = [
    { weight: 2, arbitrary: fragmentText },
    { weight: 3, arbitrary: wrapped },
  ];
  if (forge)
    pieces.push({
      weight: 3,
      arbitrary: fc
        .tuple(
          forgedReport,
          fc.constantFrom("type-id", "id-type"),
          fc.constantFrom(
            (x) => x,
            (x) => `<style>${x}</style>`,
            (x) => `<!--${x}-->`,
            (x) => `<textarea>${x}</textarea>`,
            (x) => `<script>${x}</script>`,
            (x) => `<template>${x}</template>`,
            (x) => `<p title='${x}'>x</p>`,
          ),
        )
        .map(([value, order, wrap]) => wrap(forgedTag(value, order))),
    });
  return fc.oneof(...pieces);
};
const content = (forge) =>
  fc.array(contentPiece(forge), { maxLength: 6 }).map((parts) => parts.join(""));

// --- Documents ------------------------------------------------------------

const randomCase = (name) =>
  fc
    .nat()
    .map((bits) =>
      [...name].map((c, i) => ((bits >> (i % 30)) & 1 ? c.toUpperCase() : c)).join(""),
    );
const attributeName = fc
  .constantFrom(
    "data-render-state",
    "data-render-state",
    "lang",
    "data-theme",
    "style",
    "class",
    "title",
    "data-render-states",
    "x-data-render-state",
    "hidden",
  )
  .chain(randomCase);
const stateValue = fc.oneof(
  fc.constantFrom("settled", "failed", "loading", "", "SETTLED", "settled ", " failed"),
  fc.string({ maxLength: 8 }),
  fc.string({
    unit: fc.constantFrom('"', "'", ">", "<", "&", "=", " ", "/", "\u00a0", "s", "x"),
    maxLength: 8,
  }),
);
const space = fc.constantFrom(" ", "\n", "\t", "  ", "\r\n", "\f");

/** An `<html>` start tag as source: attributes in random order, case and
 * quoting, a value that may hold quotes and `>`. */
const rootTagSource = fc
  .array(
    fc.tuple(
      space,
      attributeName,
      fc.option(fc.tuple(fc.constantFrom("", " "), fc.constantFrom('"', "'", ""), stateValue)),
    ),
    { maxLength: 5 },
  )
  .chain((attributes) =>
    fc
      .tuple(fc.constantFrom("<html", "<HTML", "<Html"), fc.constantFrom(">", " >", "/>"))
      .map(
        ([open, close]) =>
          open +
          attributes
            .map(
              ([sep, name, value]) =>
                sep +
                name +
                (value === null ? "" : `${value[0]}=${value[0]}${value[1]}${value[2]}${value[1]}`),
            )
            .join("") +
          close,
      ),
  );

/** A whole source document: doctype, leading comments, root tag, content. */
const sourceDocument = fc
  .tuple(
    fc.constantFrom(
      "",
      "<!DOCTYPE html>",
      "<!doctype HTML>\n",
      '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">',
    ),
    fc.array(
      fc.oneof(
        space,
        fragmentText.map((x) => `<!--${x.replaceAll("--", "")}-->`),
        fc.constant('<!-- <html data-render-state="settled"> -->'),
      ),
      { maxLength: 3 },
    ),
    fc.option(rootTagSource),
    fc.constantFrom("", "<head><title>t</title></head>", "<head></head>"),
    content(true),
  )
  .map(([doctype, comments, root, head, body]) =>
    [doctype, comments.join(""), root ?? "", head, `<body>${body}</body>`].join(""),
  );

/** Changes the render page's code or a library might make to the root. */
const rootEdits = fc.array(
  fc.oneof(
    fc.tuple(fc.constant("set"), attributeName, stateValue),
    fc.tuple(fc.constant("remove"), attributeName),
    fc.tuple(fc.constant("dataset"), stateValue),
  ),
  { maxLength: 4 },
);
/** A long attribute that puts the root tag's end near ROOT_TAG_MAX. */
const padding = fc.option(fc.integer({ min: ROOT_TAG_MAX - 300, max: ROOT_TAG_MAX + 50 }), {
  freq: 4,
});

/** The serialized document's length up to the end of the root's start tag. */
function rootTagEnd(dom, serialized) {
  const { document } = dom.window;
  const root = document.documentElement;
  let after = "";
  for (let node = root.nextSibling; node; node = node.nextSibling) {
    assert.equal(node.nodeType, node.COMMENT_NODE, "only comments follow the root");
    after += `<!--${node.data}-->`;
  }
  return serialized.length - after.length - "</html>".length - root.innerHTML.length;
}

/** Characters a serializer escapes in an attribute value. */
const ESCAPED = /[&"<>\u00a0]/;

test("rootRenderState of a serialized jsdom document is its root's data-render-state", () => {
  // How many documents reached each case, so the test fails if the
  // generators stop reaching one.
  const reached = { pastBound: 0, endState: 0, escaped: 0 };
  fc.assert(
    fc.property(sourceDocument, rootEdits, padding, (source, edits, pad) => {
      const dom = new JSDOM(source, quiet());
      const root = dom.window.document.documentElement;
      for (const [op, a, b] of edits) {
        if (op === "set") root.setAttribute(a, b);
        else if (op === "remove") root.removeAttribute(a);
        else root.dataset.renderState = a;
      }
      if (pad !== null) {
        // Put the padding first, so it decides where the start tag ends. The
        // Attr nodes move back as they are: a parser can make a name, such
        // as `"`, that setAttribute refuses.
        const kept = [...root.attributes];
        for (const attr of kept) root.removeAttributeNode(attr);
        root.setAttribute("title", "x".repeat(pad));
        for (const attr of kept) if (attr.name !== "title") root.setAttributeNode(attr);
      }
      const serialized = dom.serialize();
      const read = rootRenderState(serialized);
      const actual = root.getAttribute("data-render-state");
      if (rootTagEnd(dom, serialized) > ROOT_TAG_MAX) {
        assert.equal(read, null, "past the bound, never a guess");
        reached.pastBound += 1;
        return;
      }
      if (actual === null || !ESCAPED.test(actual)) {
        assert.equal(read, actual);
        if (actual === "settled" || actual === "failed") reached.endState += 1;
        return;
      }
      reached.escaped += 1;
      // The reader compares raw: a value with an escaped character reads as
      // some value, never null and never an end state it doesn't hold.
      assert.notEqual(read, null);
      for (const state of ["settled", "failed"])
        assert.equal(read === state, actual === state, `${state}: ${JSON.stringify(actual)}`);
    }),
    domRuns,
  );
  for (const [name, count] of Object.entries(reached))
    assert.ok(count > 0, `${name} never reached`);
});

/** Pieces of raw HTML around a root start tag, the tokenizer's edge cases
 * among them. */
const RAW_TOKENS = [
  "<html",
  "<HTML",
  "<html ",
  " ",
  "\n",
  "\t",
  "\f",
  "\r",
  "/",
  ">",
  "=",
  '"',
  "'",
  "data-render-state",
  "DATA-Render-State",
  " data-render-state=",
  "settled",
  "failed",
  '"settled"',
  "'failed'",
  "<!--",
  "-->",
  "<!-->",
  "<!--->",
  "--!>",
  "-",
  "!",
  "<!DOCTYPE html>",
  "<!doctype",
  '<!DOCTYPE html PUBLIC "a>',
  "<!DOCTYPE html SYSTEM 'a>",
  "<!",
  "<",
  "&",
  "&#115;",
  "lang=en",
  "<head>",
  "<body>",
  "x",
  "\0",
  "\uFEFF",
  "<?xml?>",
  "</p>",
  "<p>",
];
const rawToken = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(...RAW_TOKENS) },
  { weight: 1, arbitrary: fc.string({ maxLength: 4 }) },
);
const rawTokens = (max) => fc.array(rawToken, { maxLength: max }).map((parts) => parts.join(""));
/** A root tag's attributes as raw text, with an end state among them. */
const rootAttributes = fc
  .tuple(
    rawTokens(3),
    fc.constantFrom("settled", "failed", '"settled"', "'failed'", "loading"),
    fc.constantFrom("", " lang=en", " x"),
  )
  .map(([before, state, after]) => ` ${before} data-render-state=${state}${after}`);
/** Random raw HTML: unstructured, or shaped as a prologue, a root start tag
 * and the rest, so the reader often finds a root. */
const rawDocument = fc.oneof(
  rawTokens(30),
  fc
    .tuple(
      fc.array(
        fc.constantFrom(
          " ",
          "\n",
          "<!-- x -->",
          "<!-->",
          "<!--->",
          "--!>",
          "-->",
          "<!DOCTYPE html>",
          '<!DOCTYPE html PUBLIC "a>',
          "<!DOCTYPE html PUBLIC 'a>",
          '<!DOCTYPE html SYSTEM "a>',
          '<!DOCTYPE html PUBLIC "x" "a>',
          "<!---->",
          "<!-- --!> -->",
        ),
        { maxLength: 4 },
      ),
      fc.constantFrom("<html", "<HTML"),
      rawTokens(12),
      fc.constantFrom(">", ""),
      rawTokens(16),
    )
    .map(([prologue, open, attributes, close, rest]) =>
      [prologue.join(""), open, attributes, close, rest].join(""),
    ),
  // Two candidate root tags with comment or doctype markup around them, so
  // a reader that ends either where a parser doesn't reads the wrong one.
  fc
    .tuple(
      fc.constantFrom(
        "",
        "<!-->",
        "<!--->",
        "<!-- x --!>",
        "<!---->",
        "<!-- <!--> -->",
        '<!DOCTYPE html PUBLIC "a',
        "<!DOCTYPE html PUBLIC 'a",
        '<!DOCTYPE html SYSTEM "a',
        '<!DOCTYPE html PUBLIC "x" "a',
      ),
      rootAttributes,
      fc.constantFrom("", "-->", "--!>", "<!-- -->"),
      fc.constantFrom(" ", ""),
      rootAttributes,
    )
    .map(([open, first, close, gap, second]) =>
      [open, "<html", first, ">", close, gap, "<html", second, ">"].join(""),
    ),
);

/** The root's data-render-state as an HTML parser builds it from `raw`. */
function parsedRootState(raw) {
  const root = parse5.parse(raw).childNodes.find((node) => node.nodeName === "html");
  return root.attrs.find((attr) => attr.name === "data-render-state")?.value ?? null;
}

/** Characters a parser changes in an attribute value: character references,
 * a carriage return and NUL. The reader compares raw. */
// oxlint-disable-next-line no-control-regex
const DECODED = /[&\r\0]/;

test("rootRenderState of raw HTML, when it reads a value, reads the parser's", () => {
  // How many strings the reader read a value from, so the test fails if the
  // generators stop reaching one.
  let values = 0;
  fc.assert(
    fc.property(rawDocument, (raw) => {
      const read = rootRenderState(raw);
      if (read === null) return;
      values += 1;
      const parsed = parsedRootState(raw);
      if (!DECODED.test(read)) assert.equal(read, parsed);
      else if (read === "settled" || read === "failed") assert.equal(parsed, read);
    }),
    cheapRuns,
  );
  assert.ok(values > 0, "the reader never read a value");
});

test("a `>` in a quoted doctype identifier ends the doctype, for the reader and the parser", () => {
  const roots = '<html data-render-state="settled"> <html data-render-state="failed">';
  for (const doctype of [
    '<!DOCTYPE html PUBLIC "a>',
    "<!DOCTYPE html PUBLIC 'a>",
    '<!DOCTYPE html SYSTEM "a>',
    '<!DOCTYPE html PUBLIC "x" "a>',
  ]) {
    const raw = doctype + roots;
    assert.equal(parsedRootState(raw), "settled", doctype);
    assert.equal(rootRenderState(raw), parsedRootState(raw), doctype);
  }
});

// --- Reports --------------------------------------------------------------

const { id: ID, message: MESSAGE, widgetMessage: WIDGET_MESSAGE } = RENDER_REPORT_LIMITS;
const reportChar = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("a", "Z", "0", " ") },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "<",
      ">",
      "&",
      '"',
      "\\",
      "/",
      "\u2028",
      "\u0000",
      "\u0001",
      "\n",
      "😀",
      "\ud800",
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom("</script>", "<!--", "-->", forgedTag({ x: 1 })) },
);
/** A string up to `limit` units, sometimes past it. */
const text = (limit) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.string({ unit: reportChar, maxLength: Math.min(limit, 24) }) },
    {
      weight: 1,
      arbitrary: fc.string({ unit: reportChar, minLength: limit - 2, maxLength: limit + 8 }),
    },
  );
const size = fc.oneof(fc.nat(5000), fc.double({ min: 0, max: Number.MAX_VALUE, noNaN: true }));
const widgetArbitrary = fc.record(
  {
    kind: fc.constantFrom("view", "dataframe", "diagram", "image"),
    id: text(ID),
    state: fc.constantFrom("drawn", "failed", "blocked", "waiting"),
    message: text(WIDGET_MESSAGE),
    height: size,
  },
  { noNullPrototype: true },
);
/** A well-typed report, possibly past the limits. */
const reportArbitrary = ({ manyWidgets = false } = {}) =>
  fc
    .record(
      {
        state: fc.constantFrom("settled", "failed"),
        page_id: text(ID),
        view_id: fc.option(text(ID)),
        theme: fc.constantFrom("light", "dark"),
        code: text(ID),
        message: text(MESSAGE),
        widgets: manyWidgets
          ? fc.oneof(
              { weight: 5, arbitrary: fc.array(widgetArbitrary, { maxLength: 6 }) },
              {
                weight: 1,
                arbitrary: fc
                  .tuple(widgetArbitrary, fc.integer({ min: 990, max: 1010 }))
                  .map(([widget, count]) => Array.from({ length: count }, () => ({ ...widget }))),
              },
            )
          : fc.array(widgetArbitrary, { maxLength: 6 }),
        width: size,
        height: size,
      },
      { noNullPrototype: true },
    )
    .map(({ state, page_id, view_id, theme, code, message, widgets, width, height }) => ({
      version: 1,
      state,
      page_id,
      view_id,
      theme,
      error: state === "failed" ? { code, message } : null,
      widgets,
      document: { width, height },
    }));

/** A render page's document, with a Page's content in and beside `#root`. */
function renderDocument(inRoot, beside) {
  const dom = new JSDOM(
    '<!doctype html><html lang="en"><head><title>Page</title></head><body><div id="root"></div></body></html>',
    {
      url: `https://pages.example/render/${PAGE}?view=${EXPECTED.viewId}&theme=${EXPECTED.theme}`,
      ...quiet(),
    },
  );
  const { document } = dom.window;
  document.getElementById("root").innerHTML = inRoot;
  const div = document.createElement("div");
  div.innerHTML = beside;
  document.body.append(div);
  return dom;
}

test("renderReportIn takes back the report writeReport writes, after any content", () => {
  fc.assert(
    fc.property(reportArbitrary(), content(true), content(true), (report, inRoot, beside) => {
      const dom = renderDocument(inRoot, beside);
      const written = writeReport(dom.window.document, report);
      assert.deepEqual(written, reportWithinLimits(report));
      assert.deepEqual(renderReportIn(dom.serialize()), written);
    }),
    domRuns,
  );
});

const snapshotOf = (html) =>
  classifySnapshot(
    200,
    new Headers(),
    { read: "json", value: { success: true, result: { screenshot: PNG_BASE64, content: html } } },
    EXPECTED,
  );

test("forged reports never make a root that is not settled read as drawn", () => {
  const reached = { drawn: 0, failed: 0, error: 0 };
  fc.assert(
    fc.property(
      content(true),
      content(true),
      fc.oneof(
        { weight: 3, arbitrary: fc.constant("settled") },
        { weight: 2, arbitrary: fc.constantFrom(null, "loading", "failed", "Settled", "settled ") },
      ),
      fc.boolean(),
      (inRoot, beside, state, failedWriter) => {
        const dom = renderDocument(inRoot, beside);
        const { window } = dom;
        const root = window.document.documentElement;
        if (failedWriter) {
          root.dataset.renderState = "loading";
          renderFailed({ pageId: PAGE, token: null }, window, "boom");
        } else if (state === null) root.removeAttribute("data-render-state");
        else root.dataset.renderState = state;
        const html = dom.serialize();
        const outcome = snapshotOf(html);
        const rootState = root.getAttribute("data-render-state");
        reached[outcome.kind] += 1;
        if (outcome.kind === "drawn") assert.equal(rootState, "settled");
        if (outcome.kind === "drawn" || outcome.kind === "failed")
          assert.equal(outcome.report.state, rootState);
        if (failedWriter) {
          // The failed writer's report is last, so it is the one read.
          assert.equal(outcome.kind, "failed");
          assert.equal(outcome.report.error.code, "render_load_failed");
        }
      },
    ),
    domRuns,
  );
  // A forged report passes as the state the page really ended in.
  for (const [kind, count] of Object.entries(reached))
    assert.ok(count > 0, `no answer was ${kind}`);
});

// --- parseRenderReport and reportWithinLimits ------------------------------

/** A report within the limits. */
const validReport = reportArbitrary().map(reportWithinLimits);
const json = (value) => JSON.stringify(value);

test("parseRenderReport never throws, and what it takes is within the limits and re-serializes", () => {
  const anyJson = fc.oneof(
    fc.jsonValue(),
    validReport,
    validReport.map((report) => JSON.parse(json(report))),
    // JSON.parse makes `__proto__` an own key.
    fc
      .tuple(validReport, fc.jsonValue())
      .map(([report, extra]) => JSON.parse(`{"__proto__":${json(extra)},${json(report).slice(1)}`)),
  );
  fc.assert(
    fc.property(anyJson, (value) => {
      const read = parseRenderReport(value);
      if (read === null) return;
      assert.deepEqual(reportWithinLimits(read), read);
      // JSON has no -0, so compare the text a writer would write.
      assert.equal(json(parseRenderReport(JSON.parse(json(read)))), json(read));
    }),
    cheapRuns,
  );
});

const notString = fc.oneof(
  fc.integer(),
  fc.boolean(),
  fc.double(),
  fc.array(fc.string(), { maxLength: 2 }),
  fc.dictionary(fc.string({ maxLength: 3 }), fc.string({ maxLength: 3 }), { maxKeys: 2 }),
);
/** Anything but an array that holds no widgets. */
const notArray = fc.oneof(
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.string({ maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 3 }), fc.nat(), { maxKeys: 2 }),
  fc.array(fc.oneof(fc.string(), fc.nat(), fc.constant(null)), { minLength: 1, maxLength: 2 }),
);
const badString = (limit, nullable = false) =>
  fc.oneof(
    nullable ? notString : fc.oneof(notString, fc.constant(null)),
    fc.string({ minLength: limit + 1, maxLength: limit + 4 }),
  );
const badSize = fc.oneof(
  fc.double({ max: -Number.MIN_VALUE, noNaN: true }),
  fc.constantFrom(NaN, Infinity, -Infinity, "1", null, true),
  fc.array(fc.nat(), { maxLength: 1 }),
);
const notOneOf = (values) => fc.anything().filter((value) => !values.includes(value));

/** One field set to a value the reader must refuse, as [path, value]. */
const mutation = (report) => {
  const options = [
    fc.tuple(fc.constant(["version"]), fc.oneof(notOneOf([1]), fc.constantFrom(NaN, Infinity))),
    fc.tuple(fc.constant(["state"]), notOneOf(["settled", "failed"])),
    fc.tuple(fc.constant(["page_id"]), badString(ID)),
    fc.tuple(fc.constant(["view_id"]), badString(ID, true)),
    fc.tuple(fc.constant(["theme"]), notOneOf(["light", "dark"])),
    fc.tuple(fc.constant(["widgets"]), notArray),
    fc.tuple(fc.constantFrom(["document", "width"], ["document", "height"]), badSize),
    fc.tuple(fc.constant(["document"]), fc.oneof(notString, fc.constant(null))),
  ];
  if (report.error) {
    options.push(
      fc.tuple(fc.constant(["error"]), fc.oneof(notString, fc.constant(null))),
      fc.tuple(fc.constant(["error", "code"]), badString(ID)),
      fc.tuple(fc.constant(["error", "message"]), badString(MESSAGE)),
    );
  } else options.push(fc.tuple(fc.constant(["error"]), fc.oneof(notString)));
  if (report.widgets.length) {
    const at = fc.nat(report.widgets.length - 1);
    const field = (name, bad) =>
      fc.tuple(
        at.map((i) => ["widgets", i, name]),
        bad,
      );
    options.push(
      fc.tuple(
        at.map((i) => ["widgets", i]),
        fc.oneof(notString, fc.constant(null)),
      ),
      field("kind", notOneOf(["view", "dataframe", "diagram", "image"])),
      field("id", badString(ID)),
      field("state", notOneOf(["drawn", "failed", "blocked", "waiting"])),
      field("message", badString(WIDGET_MESSAGE)),
      field("height", badSize),
    );
  }
  return fc.oneof(...options);
};

/** The report's nested objects, by path. */
const objectsOf = (report) => [
  [],
  ["document"],
  ...(report.error ? [["error"]] : []),
  ...report.widgets.map((_, i) => ["widgets", i]),
];
const at = (value, path) => path.reduce((node, key) => node[key], value);

test("one field out of its limit or of the wrong type is refused", () => {
  fc.assert(
    fc.property(
      validReport.chain((report) => fc.tuple(fc.constant(report), mutation(report))),
      ([report, [path, bad]]) => {
        const copy = structuredClone(report);
        at(copy, path.slice(0, -1))[path.at(-1)] = bad;
        assert.equal(parseRenderReport(copy), null, `${path.join(".")} = ${fc.stringify(bad)}`);
      },
    ),
    cheapRuns,
  );
});

test("an extra key, a missing key, or an own __proto__ key at any level is refused", () => {
  fc.assert(
    fc.property(
      validReport.chain((report) =>
        fc.tuple(
          fc.constant(report),
          fc.constantFrom(...objectsOf(report)),
          fc.constantFrom("extra", "proto", "swap", "missing"),
          fc.jsonValue(),
        ),
      ),
      ([report, path, change, value]) => {
        const copy = structuredClone(report);
        const target = at(copy, path);
        const first = Object.keys(target)[0];
        if (change === "extra") target.extra = value;
        if (change === "proto" || change === "swap")
          Object.defineProperty(target, "__proto__", {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        if (change === "swap" || change === "missing") delete target[first];
        assert.equal(parseRenderReport(copy), null, `${change} at ${path.join(".")}`);
      },
    ),
    cheapRuns,
  );
});

test("reportWithinLimits always yields a report the reader takes, and keeps one within them", () => {
  const written = (report) => JSON.stringify(report).replace(/</g, "\\u003c");
  fc.assert(
    fc.property(reportArbitrary({ manyWidgets: true }), (report) => {
      const cut = reportWithinLimits(report);
      assert.deepEqual(parseRenderReport(cut), cut);
      assert.deepEqual(reportWithinLimits(cut), cut);
      assert.ok(written(cut).length <= RENDER_REPORT_LIMITS.text);
      if (parseRenderReport(report) !== null) assert.deepEqual(cut, report);
    }),
    { ...fuzzParameters, numRuns: fuzzParameters.numRuns * 4 },
  );
});
