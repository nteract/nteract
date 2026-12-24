// PageOutline under React's own scheduling, with no act(): how often it sets
// state while someone types matters as much as what it draws. Its layout in a
// real window is covered by scripts/outline-follow-smoke.mjs.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as A from "@automerge/automerge";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  HTMLElement: dom.window.HTMLElement,
  requestAnimationFrame: dom.window.requestAnimationFrame,
  cancelAnimationFrame: dom.window.cancelAnimationFrame,
  // heading-links.ts escapes block ids for its selectors.
  CSS: { escape: (value) => String(value).replace(/["\\]/g, "\\$&") },
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
after(() => {
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./PageOutline.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "test-component",
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { PageOutline } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

const RICH = ["blocks", "a", "richText"];
const marker = (type, attrs = {}) => ({
  type,
  parents: [],
  attrs,
  isEmbed: false,
});

/** A Page of two headings, each over a paragraph, its article drawn. */
function page() {
  const observers = new Set();
  const session = {
    pageId: "page-a",
    doc: A.change(A.from({ blocks: { a: { position: "a0", richText: "" } } }), (doc) => {
      A.splitBlock(doc, RICH, 0, marker("heading", { level: 2 }));
      A.splice(doc, RICH, 1, 0, "Heading");
      A.splitBlock(doc, RICH, 8, marker("paragraph"));
      A.splitBlock(doc, RICH, 9, marker("heading", { level: 2 }));
      A.splice(doc, RICH, 10, 0, "Second");
      A.splitBlock(doc, RICH, 16, marker("paragraph"));
    }),
    now: () => 0,
    peers: new Map(),
    agentPresence: new Map(),
    agentProgress: new Map(),
    watchPresence: () => () => {},
    observeChange(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    type(text) {
      this.doc = A.change(this.doc, (doc) =>
        A.splice(doc, RICH, doc.blocks.a.richText.length, 0, text),
      );
      for (const fn of observers) fn();
    },
  };
  const article = document.body.appendChild(document.createElement("article"));
  article.innerHTML =
    '<div data-block-id="a"><wg-content><h2>Heading</h2><p>one</p><h2>Second</h2><p>two</p></wg-content></div>';
  return { session, article };
}

const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));

async function mount(t) {
  const { session, article } = page();
  const errors = [];
  // A throw inside an event listener reaches the window, as in a browser.
  const failed = (event) => {
    event.preventDefault();
    errors.push(event.message);
  };
  window.addEventListener("error", failed);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container, {
    onUncaughtError: (error) => errors.push(String(error)),
  });
  t.after(async () => {
    root.unmount();
    await frame();
    window.removeEventListener("error", failed);
    container.remove();
    article.remove();
  });
  root.render(createElement(PageOutline, { article: { current: article }, session }));
  await frame();
  await frame();
  article.addEventListener("beforeinput", (event) => session.type(event.data));
  const press = (data) => {
    article.dispatchEvent(new dom.window.InputEvent("beforeinput", { data }));
  };
  return { article, container, errors, press };
}

test("keys that outrun React's scheduler don't add up to an update loop", async (t) => {
  const { errors, press } = await mount(t);
  // Each key commits in a microtask. No scheduler task or frame runs between
  // two keys, as when queued input holds the main thread. React stops at 50.
  for (let i = 0; i < 120; i++) {
    press("x");
    await Promise.resolve();
  }
  await frame();
  assert.deepEqual(errors, []);
});

test("the outline marks the heading the caret is under", async (t) => {
  const { article, container, press } = await mount(t);
  const active = () => container.querySelector('[aria-current="location"]')?.textContent ?? null;
  const [first, second] = article.querySelectorAll("p");
  document.getSelection().collapse(first.firstChild, 1);
  await frame();
  await frame();
  assert.equal(active(), "Heading");
  document.getSelection().collapse(second.firstChild, 1);
  press("x");
  await frame();
  await frame();
  assert.equal(active(), "Second");
});
