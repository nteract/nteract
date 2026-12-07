// main.tsx and the head script (theme-bootstrap.ts) at a render link, mounted
// in jsdom with the network and the editor chunk replaced: the token leaves
// the address before any request, the app never mounts, nothing asks for
// /api/, /p/ or /mcp, and browser storage stays empty.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";

const PAGE = "11111111-1111-4111-8111-111111111111";
const virtualConsole = new VirtualConsole();
virtualConsole.sendTo(console, { omitJSDOMErrors: true });
const dom = new JSDOM('<!doctype html><head></head><body><div id="root"></div></body>', {
  url: `https://pages.example/render/${PAGE}?theme=dark#t=pr1.secret`,
  pretendToBeVisual: true,
  virtualConsole,
});
const opened = [];
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  location: dom.window.location,
  history: dom.window.history,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  // jsdom has no IndexedDB: a stand-in that records every database opened.
  indexedDB: { open: (name) => (opened.push(name), {}) },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  CSS: { escape: (value) => String(value) },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
dom.window.indexedDB = globalThis.indexedDB;
const originalFetch = globalThis.fetch;
const requests = [];
const fetchStub = async (url) => {
  requests.push({ path: new URL(String(url), location.href).pathname, hash: location.hash });
  return Response.json({ error: "Not in this fixture" }, { status: 404 });
};
globalThis.fetch = fetchStub;
dom.window.fetch = fetchStub;
// The shell's own timers outlive the test; record them so the file can end.
const timers = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
const pending = new Set();
globalThis.setTimeout = (...args) => {
  const id = timers.setTimeout(...args);
  pending.add(id);
  return id;
};
globalThis.setInterval = (...args) => {
  const id = timers.setInterval(...args);
  pending.add(id);
  return id;
};
after(() => {
  for (const id of pending) clearTimeout(id);
  Object.assign(globalThis, timers);
  globalThis.fetch = originalFetch;
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});

const require = createRequire(import.meta.url);
const bundle = (entry) =>
  build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [
      {
        name: "render-shell",
        setup(build) {
          build.onResolve({ filter: /\/card-backfill\.ts$/ }, () => ({
            path: "card-backfill",
            namespace: "card-backfill-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "card-backfill-stub" }, () => ({
            contents: "export function startCardBackfill() { return { offer() {}, stop() {} }; }",
          }));
          // The editor chunk: only the render page's entry, which records
          // what main.tsx hands it.
          build.onResolve({ filter: /\/page-editor\.ts$/ }, () => ({
            path: "page-editor",
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents:
              "export function onRendererUnavailable() {}\n" +
              "export function renderPage(route) { (globalThis.__renders ??= []).push({ route, hash: location.hash }); }",
            loader: "js",
          }));
          build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
            path: pathToFileURL(require.resolve(path)).href,
            external: true,
          }));
          build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
        },
      },
    ],
  }).then((result) => Buffer.from(result.outputFiles[0].contents).toString("base64"));
const [head, app] = await Promise.all([bundle("./theme-bootstrap.ts"), bundle("./main.tsx")]);
const run = (source) => import(`data:text/javascript;base64,${source}#${Math.random()}`);
const until = async (check, label) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => timers.setTimeout(r, 5));
  assert.ok(check(), label);
};

test("a render link mounts no app, requests no viewer route and writes no storage", async () => {
  // The head script runs first, as theme.js does.
  await run(head);
  await run(app);
  await until(() => globalThis.__renders?.length === 1, "the render page started");
  const [{ route, hash }] = globalThis.__renders;
  assert.deepEqual(route, { pageId: PAGE, token: "pr1.secret" });
  assert.equal(hash, "", "the token left the address before the render page ran");
  assert.equal(location.href, `https://pages.example/render/${PAGE}?theme=dark`);
  // The app never mounted: the root holds nothing, no header, no library.
  assert.equal(document.getElementById("root").childElementCount, 0);
  assert.equal(document.querySelector("header, .app-header, nav"), null);
  for (const { path, hash } of requests) {
    assert.doesNotMatch(path, /^\/(api|p|mcp)(\/|$)/, path);
    assert.equal(hash, "", `${path} went out with the fragment in the address`);
  }
  assert.equal(window.localStorage.length, 0, "localStorage stays empty");
  assert.equal(window.sessionStorage.length, 0, "sessionStorage stays empty");
  assert.deepEqual(opened, [], "no IndexedDB database opened");
});
