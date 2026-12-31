import { withModulePreloads } from "../scripts/viewer-chunks.mjs";
import { JSDOM } from "jsdom";
import { prepareExecutableImage, preloadExecutableView } from "./view-preloads.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("./PagePreview.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [
    {
      name: "test-component",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { PagePreview, joinLinks, previewHref, previewSrc, previewNodes } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);
const asset = `/api/pages/5f0c4a5e-6c1e-4b0e-9a8f-0d0d4c5e6f70/assets/${"a".repeat(64)}`;
const render = (blocks, title = "Roadmap") =>
  renderToStaticMarkup(
    createElement(PagePreview, { preview: { title, blocks, truncated: false } }),
  );

test("the preview renders allowed elements in the editor's markup", () => {
  const html = render([
    {
      id: "b1",
      content: [
        ["h1", {}, "Plan"],
        [
          "p",
          {},
          "A ",
          ["strong", {}, "bold"],
          " ",
          ["a", { href: "https://x.example", title: "" }, "link"],
        ],
        [
          "ul",
          { "data-task-list": "true" },
          [
            "li",
            { "data-task-checked": "true" },
            ["input", { type: "checkbox", checked: "" }],
            ["div", {}, ["p", {}, "done"]],
          ],
        ],
        ["p", {}, ["img", { src: asset, alt: "Figure" }]],
      ],
    },
  ]);
  assert.match(html, /<main class="workspace document page-preview" aria-busy="true">/);
  assert.match(html, /<h1 class="document-title document-preview-title">Roadmap<\/h1>/);
  assert.match(
    html,
    /<section class="page-block" data-preview-block="b1"><div class="rich-editor wordgard-editor"><div class="wordgard-document"><div class="preview-content"><h1>Plan<\/h1>/,
  );
  assert.match(html, /<a href="https:\/\/x.example" title="">link<\/a>/);
  assert.match(
    html,
    /<ul data-task-list="true"><li data-task-checked="true"><input type="checkbox" disabled="" tabindex="-1" checked=""\/>/,
  );
  assert.match(html, new RegExp(`<img src="${asset}" alt="Figure" loading="lazy"/>`));
  assert.match(html, /role="status">Opening…</);
  assert.equal(html.includes("wg-content"), false, "editor locators never match the preview");
});

test("a component draws as the empty box the editor starts from", () => {
  const html = render([
    { id: "b1", content: [["p", {}, "Up ", ["span", { "data-component": "Sparkline" }]]] },
  ]);
  assert.match(
    html,
    /<span class="pages-component-figure" data-component="Sparkline" data-state="waiting"><\/span>/,
  );
});

test("the preview keeps only text from anything outside its allowlist", () => {
  const html = render(
    [
      {
        id: "b1",
        content: [
          ["script", {}, "alert(1)"],
          ["p", { onclick: "alert(1)", style: "x", class: "y" }, "safe"],
          ["a", { href: "javascript:alert(1)" }, "bad link"],
          ["a", { href: "//evil.example/x" }, "protocol-relative"],
          ["img", { src: "https://evil.example/x.png\u0000", alt: "bad" }],
          ["img", { src: "data:image/png;base64,AAAA", alt: "inline" }],
          ["iframe", { src: "https://evil.example" }, "framed"],
          { not: "a node" },
          ["p", {}, "<b>escaped</b>"],
        ],
      },
    ],
    "<img src=x onerror=alert(1)>",
  );
  assert.equal(
    /<script|<iframe|onclick|style=|class="y"|javascript:|evil\.example|data:image/.test(html),
    false,
  );
  assert.match(
    html,
    /alert\(1\)<p>safe<\/p><a>bad link<\/a><a>protocol-relative<\/a>framed<p>&lt;b&gt;escaped&lt;\/b&gt;<\/p>/,
  );
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;<\/h1>/);
});

test("the preview renders auto-fitted tables in the editor's scroll wrapper and rejects invalid widths", () => {
  const html = render([
    {
      id: "b1",
      content: [
        [
          "table",
          { "data-table-min-width": "720", "data-table-prefers-wide": "true" },
          [
            "colgroup",
            {},
            ["col", { "data-col-width": "20" }],
            ["col", { "data-col-width": "80" }],
            ["col", { "data-col-width": "999;color:red" }],
          ],
          [
            "tbody",
            {},
            [
              "tr",
              {},
              ["th", { "data-table-header": "true", "data-align": "left" }, "Key"],
              ["th", { "data-table-header": "true", "data-align": "right" }, "Score"],
            ],
          ],
        ],
      ],
    },
  ]);
  assert.match(
    html,
    /<div class="pages-table-block" data-table-prefers-wide="true"><div class="pages-table-scroll"><table style="--pages-table-min-width:720px"><colgroup><col style="width:20%"\/><col style="width:80%"\/><col\/><\/colgroup>/,
  );
  assert.equal(html.includes('data-wide="true"'), false);
  assert.match(html, /<th data-table-header="true" data-align="left">Key<\/th>/);
  assert.match(
    html,
    /<th data-table-header="true" data-align="right" style="text-align:right">Score<\/th>/,
  );
  assert.equal(html.includes("color:red"), false);
});

test("inert card previews omit prose-width colgroups and min-width on tables", () => {
  const html = renderToStaticMarkup(
    createElement(
      "div",
      null,
      ...previewNodes(
        [
          [
            "table",
            { "data-table-min-width": "880", "data-table-prefers-wide": "true" },
            [
              "colgroup",
              {},
              ["col", { "data-col-width": "84" }],
              ["col", { "data-col-width": "8" }],
              ["col", { "data-col-width": "8" }],
            ],
            [
              "tbody",
              {},
              [
                "tr",
                {},
                ["th", { "data-table-header": "true", "data-align": "left" }, "Decision"],
                ["th", { "data-table-header": "true", "data-align": "left" }, "Owner"],
                ["th", { "data-table-header": "true", "data-align": "left" }, "Status"],
              ],
            ],
          ],
        ],
        "card",
        { inert: true },
      ),
    ),
  );
  assert.equal(
    html.includes("<colgroup"),
    false,
    "prose-calibrated column percentages stay out of narrow cards",
  );
  assert.equal(
    html.includes("--pages-table-min-width"),
    false,
    "card tables do not carry a horizontal scroll floor",
  );
  assert.match(
    html,
    /<div class="pages-table-block"><div class="pages-table-scroll"><table><tbody><tr><th data-table-header="true" data-align="left">Decision<\/th>/,
  );
});

test("preview link and image rules", () => {
  assert.equal(previewHref("/p/x"), "/p/x");
  assert.equal(previewHref("#h"), "#h");
  assert.equal(previewHref("mailto:a@b.c"), "mailto:a@b.c");
  for (const bad of ["javascript:x", "//evil", "data:x", " https://x", 1])
    assert.equal(previewHref(bad), null);
  assert.equal(previewSrc(asset), asset);
  assert.equal(previewSrc("https://cdn.example/a.png"), "https://cdn.example/a.png");
  for (const bad of ["http://x/a.png", "/api/pages/x/assets/y", "data:image/png;base64,AA"])
    assert.equal(previewSrc(bad), null);
});

test("a link the host split into fragments draws once, with its formatting inside", () => {
  const here = "1a160b47-6df1-4983-81eb-489ca5a26812";
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  const a = (text) => ["a", { href: `/p/${other}`, title: null }, text];
  // As model/page-preview.ts renders one text node at a time.
  const content = [
    [
      "p",
      {},
      "See ",
      a("the "),
      ["strong", {}, a("evening")],
      ["mark", { "data-highlight": "yellow" }, ["code", {}, a("now")]],
      a(" focus"),
      ", then ",
      a("again"),
      ["a", { href: "https://nteract.io" }, "docs"],
    ],
  ];
  assert.deepEqual(joinLinks(content), [
    [
      "p",
      {},
      "See ",
      [
        "a",
        { href: `/p/${other}`, title: null },
        "the ",
        ["strong", {}, "evening"],
        ["mark", { "data-highlight": "yellow" }, ["code", {}, "now"]],
        " focus",
      ],
      ", then ",
      a("again"),
      ["a", { href: "https://nteract.io" }, "docs"],
    ],
  ]);
  // A link that is the only thing in a mark, with nothing after, stays put.
  assert.deepEqual(joinLinks([["em", {}, a("x"), "y"]]), [["em", {}, a("x"), "y"]]);
  const globals = { location: globalThis.location };
  globalThis.location = new URL(`https://pages.example/project/prj_${other}`);
  try {
    const html = renderToStaticMarkup(
      createElement("div", null, previewNodes(content, "b", { currentPageId: here })),
    );
    assert.equal(html.match(/class="page-link"/g)?.length, 2, "one per link, not per fragment");
    assert.match(
      html,
      /<a href="\/p\/2b[^"]*" class="page-link" data-page-id="2b[^"]*">the <strong>evening<\/strong>/,
    );
    // The open Page's own links, which a Project route doesn't name, get none.
    const own = renderToStaticMarkup(
      createElement(
        "div",
        null,
        previewNodes([["p", {}, ["a", { href: `/p/${here}#plan` }, "plan"]]], "c", {
          currentPageId: here,
        }),
      ),
    );
    assert.doesNotMatch(own, /page-link/);
    const html2 = renderToStaticMarkup(
      createElement(PagePreview, {
        preview: { title: "T", blocks: [{ id: "b", content: content }], truncated: false },
        pageId: other,
      }),
    );
    assert.doesNotMatch(html2, /page-link/, "the previewed Page's own links");
  } finally {
    globalThis.location = globals.location;
  }
});

test("neighboring views reserve separate placeholders without exposing their ids", () => {
  const html = render([
    {
      id: "b",
      content: [
        ["figure", { "data-view": "one-internal" }, "one-internal"],
        ["figure", { "data-view": "two-internal" }, "two-internal"],
      ],
    },
  ]);
  assert.equal(html.match(/class="preview-view"/g)?.length, 2);
  assert.doesNotMatch(html, /-internal|iframe/);
});

test("opening figures use only a theme-matched image in this Page", () => {
  const pageId = asset.split("/")[3];
  const image = { asset_id: "a".repeat(64), width: 720, height: 408 };
  const html = renderToStaticMarkup(
    createElement(PagePreview, {
      pageId,
      preview: {
        blocks: [
          {
            id: "b",
            content: ["one", "two", "three"].map((id) => ["figure", { "data-view": id }, id]),
          },
        ],
        view_snapshots: {
          one: { light: image },
          two: { dark: image },
          three: { light: { ...image, asset_id: "../other" } },
        },
      },
    }),
  );
  assert.ok(html.includes(asset), html);
  assert.equal(html.match(/<img /g)?.length, 1);
  assert.match(html, /width="720" height="408"/);
  assert.match(html, /height:204px/);
  assert.doesNotMatch(html, /skeleton|\.\.\/other/);
});

function previewImage() {
  const dom = new JSDOM(
    withModulePreloads(
      '<head>    <link rel="stylesheet" href="/app.css" />\n</head><body><img></body>',
      [],
      {
        preload: ["public/chunks/SHARED23.js"],
        prefetch: [
          "public/chunks/RENDER23.js",
          "public/chunks/RUNTIME2.js",
          "public/chunks/SHARED23.js",
        ],
      },
    ),
    { pretendToBeVisual: true },
  );
  const doc = dom.window.document;
  const image = doc.querySelector("img");
  const observers = new Set();
  dom.window.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(target) {
      assert.equal(target, image);
      observers.add(this);
    }
    disconnect() {
      observers.delete(this);
    }
  };
  const visible = (shown) => {
    for (const observer of observers)
      observer.callback([{ isIntersecting: shown, intersectionRatio: shown ? 1 : 0 }]);
  };
  return { dom, doc, image, observers, visible };
}

test("only a visible loaded executable picture starts the build's renderer hints, once", () => {
  const { dom, doc, image, observers, visible } = previewImage();
  const handler = (executable, ready = true) =>
    previewNodes([["figure", { "data-view": "plot" }]], "block", {
      currentPageId: asset.split("/")[3],
      executableImageRef: ready ? prepareExecutableImage : undefined,
      pictures: {
        plot: { executable, light: { asset_id: "a".repeat(64), width: 720, height: 408 } },
      },
    })[0].props.children.props.ref;
  assert.equal(
    handler(undefined),
    undefined,
    "ordinary charts and older hosts use the normal lazy path",
  );
  assert.equal(handler(true, false), undefined, "the editor must be loaded first");
  const attach = handler(true);
  assert.equal(attach, prepareExecutableImage);
  Object.defineProperty(image, "naturalWidth", { value: 720 });
  Object.defineProperty(image, "complete", { value: true });
  const hints = () => doc.head.querySelectorAll("link[rel=prefetch]").length;
  assert.equal(hints(), 0);
  const connection = { saveData: true };
  Object.defineProperty(dom.window.navigator, "connection", { value: connection });
  attach(image);
  assert.equal(observers.size, 0);
  connection.saveData = false;
  attach(image);
  visible(false);
  assert.equal(hints(), 0, "a below-fold image can load ahead of scrolling");
  visible(true);
  attach(image);
  assert.equal(observers.size, 0);
  assert.equal(hints(), 3);
  assert.equal(doc.head.querySelector("link[rel=modulepreload]"), null);
  for (const link of doc.head.querySelectorAll("link[rel=prefetch]"))
    link.dispatchEvent(new dom.window.Event("error"));
  preloadExecutableView(doc);
  const live = doc.head.querySelectorAll("link[rel=modulepreload]");
  assert.deepEqual(
    [...live].map((link) => link.getAttribute("href")),
    ["/chunks/SHARED23.js"],
  );
  dom.window.close();
});

test("a warm dashboard waits for the image, and skips a preview that unmounted", () => {
  const { dom, doc, image, observers, visible } = previewImage();
  Object.defineProperty(image, "complete", { value: false });
  const cancel = prepareExecutableImage(image);
  cancel();
  Object.defineProperty(image, "naturalWidth", { value: 720 });
  image.dispatchEvent(new dom.window.Event("load"));
  assert.equal(observers.size, 0);
  const detach = prepareExecutableImage(image);
  assert.equal(observers.size, 0);
  image.dispatchEvent(new dom.window.Event("load"));
  assert.equal(observers.size, 1);
  detach();
  visible(true);
  assert.equal(doc.head.querySelector("link[rel=prefetch]"), null);
  prepareExecutableImage(image);
  image.dispatchEvent(new dom.window.Event("load"));
  visible(true);
  assert.equal(
    doc.head.querySelector("link[rel=prefetch]").getAttribute("href"),
    "/chunks/RENDER23.js",
  );
  dom.window.close();
});
