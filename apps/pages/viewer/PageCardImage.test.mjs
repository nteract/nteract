import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("./PageCardPreview.tsx", import.meta.url))],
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
const { PageCardPreview, titledViews } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);

const pageId = "5f0c4a5e-6c1e-4b0e-9a8f-0d0d4c5e6f70";
const hash = "a".repeat(64);
const card = {
  v: 1,
  card_hash: hash,
  blocks: [{ id: "b", content: [["h1", {}, "Goals"]] }],
};
const image = {
  card_hash: hash,
  light: `/api/pages/${pageId}/card-image/${hash}-light.webp`,
  dark: `/api/pages/${pageId}/card-image/${hash}-dark.png`,
};
const render = (value) => renderToStaticMarkup(createElement(PageCardPreview, { card: value }));

test("a card with images draws both themes over the JSON card", () => {
  const html = render({ ...card, image });
  assert.match(html, /<h1>Goals<\/h1>/, "the JSON card stays underneath");
  assert.match(
    html,
    new RegExp(`<img class="page-card-image" data-theme="light" src="${image.light}"`),
  );
  assert.match(
    html,
    new RegExp(`<img class="page-card-image" data-theme="dark" src="${image.dark}"`),
  );
  assert.match(html, /loading="lazy"/);
  assert.match(html, /alt=""/);
});

test("a card without images, or with references that aren't the image route, draws the JSON only", () => {
  for (const value of [
    card,
    { ...card, image: { ...image, light: "https://example.com/x.webp" } },
    { ...card, image: { ...image, dark: `/api/pages/${pageId}/assets/${hash}` } },
    { ...card, image: { light: image.light, dark: image.dark } },
  ]) {
    const html = render(value);
    assert.match(html, /<h1>Goals<\/h1>/);
    assert.equal(html.includes("<img"), false, JSON.stringify(value.image));
  }
});

const images = (html) =>
  [...html.matchAll(/<img [^>]*>/g)].map(([tag]) => ({
    theme: tag.match(/data-theme="(\w+)"/)[1],
    loading: tag.match(/loading="(\w+)"/)?.[1],
    priority: tag.match(/fetchPriority="(\w+)"/i)?.[1] ?? null,
    decoding: tag.match(/decoding="(\w+)"/)?.[1],
    width: tag.match(/width="(\d+)"/)?.[1],
    height: tag.match(/height="(\d+)"/)?.[1],
  }));

test("a first-screen card loads its shown theme's image eagerly at high priority", () => {
  // No window here: the theme resolves to light.
  const html = renderToStaticMarkup(
    createElement(PageCardPreview, { card: { ...card, image }, priority: true }),
  );
  assert.deepEqual(images(html), [
    {
      theme: "light",
      loading: "eager",
      priority: "high",
      decoding: "async",
      width: "640",
      height: "480",
    },
    // The hidden theme's image stays lazy, so it is never fetched while hidden.
    {
      theme: "dark",
      loading: "lazy",
      priority: null,
      decoding: "async",
      width: "640",
      height: "480",
    },
  ]);
});

test("every other card loads both images lazily, with the 4:3 ratio before CSS applies", () => {
  for (const { loading, priority, decoding, width, height } of images(render({ ...card, image }))) {
    assert.equal(loading, "lazy");
    assert.equal(priority, null);
    assert.equal(decoding, "async");
    assert.equal(Number(width) * 3, Number(height) * 4);
  }
});

test("the intrinsic size is the size cards are captured at: 640×480 pixels", async () => {
  const { CARD_HEIGHT, CARD_SCALE, CARD_WIDTH } = await import("./card-raster.ts");
  const { CARD_IMAGE_HEIGHT, CARD_IMAGE_WIDTH } = await import("./PageCardImage.tsx");
  assert.deepEqual(
    [CARD_IMAGE_WIDTH, CARD_IMAGE_HEIGHT],
    [CARD_WIDTH * CARD_SCALE, CARD_HEIGHT * CARD_SCALE],
  );
  assert.deepEqual([CARD_IMAGE_WIDTH, CARD_IMAGE_HEIGHT], [640, 480]);
});

test("card-image.css fits the full 4:3 width on grid cards while keeping 16:9 hover cards filled", () => {
  const css = readFileSync(new URL("./card-image.css", import.meta.url), "utf8");
  assert.match(css, /\.page-card-image\s*\{[^}]*object-fit:\s*contain;/s);
  assert.match(css, /\.page-card-image\s*\{[^}]*object-position:\s*top center;/s);
  assert.match(css, /\.page-card-image\s*\{[^}]*background:\s*var\(--card\);/s);
  assert.match(css, /\.page-link-card-preview\s+\.page-card-image\s*\{[^}]*object-fit:\s*cover;/s);
});

test("card table cells keep whole words instead of inheriting overflow-wrap: anywhere", () => {
  const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  assert.match(css, /\.page-card-doc\s+table\s*\{[^}]*overflow-wrap:\s*break-word;/s);
});

test("a view's placeholder shows its title from view_titles, else its id", () => {
  const view = (id) => ["div", { "data-card-placeholder": "view" }, id];
  const blocks = [
    { id: "b", content: [["h1", {}, "Timings"], view("timings_chart"), view("p95")] },
  ];
  const html = render({ ...card, blocks, view_titles: { timings_chart: "Request timings" } });
  assert.match(html, /<div data-card-placeholder="view">Request timings<\/div>/);
  assert.match(html, /<div data-card-placeholder="view">p95<\/div>/, "no title: the id");
  assert.doesNotMatch(html, /timings_chart/);
  // A card written before titles, and a malformed map, keep the id.
  for (const view_titles of [undefined, null, "x", { timings_chart: 7 }, { timings_chart: " " }])
    assert.match(render({ ...card, blocks, view_titles }), />timings_chart<\/div>/);
  // Only a view placeholder is renamed, wherever it nests.
  const nested = [["blockquote", {}, view("a"), ["p", {}, "a"]]];
  assert.deepEqual(titledViews(nested, { a: "Alpha", constructor: "no" }), [
    ["blockquote", {}, ["div", { "data-card-placeholder": "view" }, "Alpha"], ["p", {}, "a"]],
  ]);
  assert.deepEqual(titledViews([view("constructor")], {}), [view("constructor")]);
});
