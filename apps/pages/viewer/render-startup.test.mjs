// main.tsx and the head script (theme-bootstrap.ts) at a render link, mounted
// in jsdom with the network and the editor chunk replaced: the token leaves
// the address before any request, the app never mounts, nothing asks for
// /api/, /p/ or /mcp, and browser storage stays as it was. A stored dark
// theme never decides the render page's theme: `?theme=light` does.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { RENDER_ENDED_SELECTOR, renderReportIn } from "../shared/render-report.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
const virtualConsole = new VirtualConsole();
virtualConsole.sendTo(console, { omitJSDOMErrors: true });
const dom = new JSDOM('<!doctype html><head></head><body><div id="root"></div></body>', {
  url: `https://pages.example/render/${PAGE}?theme=light#t=pr1.secret`,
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
// A tab that chose the dark theme on an open Page.
const STORED = { "nteract.pages.theme": "dark" };
for (const [key, value] of Object.entries(STORED)) dom.window.localStorage.setItem(key, value);
const storage = () => ({ ...dom.window.localStorage });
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
              "if (globalThis.__editorFails) throw new Error('The editor chunk failed to load');\n" +
              "if (globalThis.__editorStalls) await new Promise(() => {});\n" +
              "export function onRendererUnavailable() {}\n" +
              "export function renderPage(route) {\n" +
              "  if (globalThis.__renderThrows) throw new Error('The render page failed to start');\n" +
              "  (globalThis.__renders ??= []).push({ route, hash: location.hash });\n" +
              "}",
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

test("a render link mounts no app, requests no viewer route and leaves storage alone", async () => {
  // The head script runs first, as theme.js does.
  await run(head);
  await run(app);
  await until(() => globalThis.__renders?.length === 1, "the render page started");
  const [{ route: given, hash }] = globalThis.__renders;
  const { loadMs, ...route } = given;
  assert.deepEqual(route, { pageId: PAGE, token: "pr1.secret" });
  assert.ok(loadMs > 0 && loadMs <= 20_000, `what is left of the load deadline: ${loadMs}`);
  assert.equal(hash, "", "the token left the address before the render page ran");
  assert.equal(location.href, `https://pages.example/render/${PAGE}?theme=light`);
  // The app never mounted: the root holds nothing, no header, no library.
  assert.equal(document.getElementById("root").childElementCount, 0);
  assert.equal(document.querySelector("header, .app-header, nav"), null);
  for (const { path, hash } of requests) {
    assert.doesNotMatch(path, /^\/(api|p|mcp)(\/|$)/, path);
    assert.equal(hash, "", `${path} went out with the fragment in the address`);
  }
  assert.deepEqual(storage(), STORED, "localStorage holds only what it held");
  assert.equal(window.sessionStorage.length, 0, "sessionStorage stays empty");
  assert.deepEqual(opened, [], "no IndexedDB database opened");
});

test("a render page that can't start ends failed, light as asked, with a report", async () => {
  globalThis.__renderThrows = true;
  document.documentElement.removeAttribute("data-render-state");
  await run(app);
  await until(() => document.documentElement.dataset.renderState === "failed", "the page failed");
  const report = JSON.parse(document.getElementById("pages-render-report").textContent);
  assert.deepEqual(report, {
    version: 1,
    state: "failed",
    page_id: PAGE,
    view_id: null,
    theme: "light",
    error: { code: "render_load_failed", message: "Error: The render page failed to start" },
    widgets: [],
    document: { width: 0, height: 0 },
  });
  assert.deepEqual(
    renderReportIn(document.documentElement.outerHTML),
    report,
    "the worker's reader takes the failed report back out of the serialized document",
  );
  assert.equal(document.querySelector(RENDER_ENDED_SELECTOR), document.documentElement);
  const root = document.documentElement;
  assert.equal(root.dataset.theme, "light", "the stored dark theme doesn't decide it");
  assert.ok(root.classList.contains("light") && !root.classList.contains("dark"));
  assert.match(
    document.querySelector(".render-failure").textContent,
    /Ask the agent for a new link/,
  );
  for (const { path } of requests) assert.doesNotMatch(path, /^\/(api|p|mcp|health)(\/|$)/, path);
  assert.deepEqual(storage(), STORED);
});

test("a render page whose editor chunk fails to load ends failed and asks for no build", async () => {
  globalThis.__renderThrows = false;
  globalThis.__editorFails = true;
  const root = document.documentElement;
  root.removeAttribute("data-render-state");
  document.getElementById("pages-render-report")?.remove();
  document.querySelector(".render-failure")?.remove();
  const before = requests.length;
  const renders = globalThis.__renders?.length ?? 0;
  await run(app);
  await until(() => root.dataset.renderState === "failed", "the page failed");
  const report = JSON.parse(document.getElementById("pages-render-report").textContent);
  assert.equal(report.state, "failed");
  assert.equal(report.error.code, "render_load_failed");
  assert.match(report.error.message, /The editor didn't load/);
  assert.equal(report.theme, "light");
  assert.ok(document.querySelector(".render-failure"), "the failure sentence draws");
  // A build check would ask /health; give one time to go out.
  await new Promise((resolve) => timers.setTimeout(resolve, 50));
  const sent = requests.slice(before).map(({ path }) => path);
  assert.deepEqual(
    sent.filter((path) => /^\/(api|p|mcp|health)(\/|$)/.test(path)),
    [],
    `requests: ${sent}`,
  );
  assert.equal(globalThis.__renders?.length ?? 0, renders, "the render page never ran");
  assert.deepEqual(storage(), STORED);
});

test("a render page whose editor chunk stalls ends failed at the load deadline", async () => {
  globalThis.__editorFails = false;
  globalThis.__editorStalls = true;
  const root = document.documentElement;
  root.removeAttribute("data-render-state");
  document.getElementById("pages-render-report")?.remove();
  document.querySelector(".render-failure")?.remove();
  const renders = globalThis.__renders?.length ?? 0;
  // The load deadline is the render shell's 20-second timer: run it at once.
  const tracked = globalThis.setInterval;
  let armed = 0;
  globalThis.setInterval = (handler, ms, ...rest) => {
    if (ms === 20_000) armed++;
    return tracked(handler, ms === 20_000 ? 0 : ms, ...rest);
  };
  try {
    await run(app);
    await until(() => root.dataset.renderState === "failed", "the page failed");
  } finally {
    globalThis.setInterval = tracked;
  }
  assert.equal(armed, 1, "one load deadline, armed by the shell");
  const report = JSON.parse(document.getElementById("pages-render-report").textContent);
  assert.equal(report.state, "failed");
  assert.deepEqual(report.error, {
    code: "render_timeout",
    message: "The Page didn't load in time.",
  });
  assert.ok(document.querySelector(".render-failure"), "the failure sentence draws");
  assert.equal(globalThis.__renders?.length ?? 0, renders, "the render page never ran");
  assert.deepEqual(storage(), STORED);
});

test("a shell that throws after taking the render route still starts the render page", async () => {
  globalThis.__editorStalls = false;
  const root = document.documentElement;
  root.removeAttribute("data-render-state");
  document.getElementById("pages-render-report")?.remove();
  document.querySelector(".render-failure")?.remove();
  const renders = globalThis.__renders?.length ?? 0;
  // The shell reads the whole address for its own routing after the render
  // boot, which reads only the path, the query and the fragment: refuse it.
  const address = globalThis.location;
  globalThis.location = new Proxy(address, {
    get(target, key) {
      if (key === "href") throw new Error("The shell failed to start");
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    await assert.rejects(run(app), /The shell failed to start/);
  } finally {
    globalThis.location = address;
  }
  assert.equal(root.dataset.renderState, "loading", "the boot ran before the throw");
  await until(() => (globalThis.__renders?.length ?? 0) === renders + 1, "the render page ran");
});
