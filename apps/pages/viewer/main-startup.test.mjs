// main.tsx's real session startup, mounted in jsdom: the shell, browser
// session maintenance and the banner region, with only the network and the
// editor chunk replaced.
import { readFile } from "node:fs/promises";
import { withWaitingMark } from "../scripts/viewer-chunks.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { PAGE_RECONNECTING, SERVER_UNREACHABLE_ACTION, SESSION_ENDED } from "./alerts.ts";
import { store as localCatalog } from "./local-catalog.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { EXPANDED_STATE_KEY, FOCUS_LINK_EVENT, readPageRoute } from "../shared/routes.ts";
import { safeReturnTo } from "../worker/http-safety.ts";

// Sign-out leaves for / through location.href, a navigation jsdom can't
// follow. Every other jsdom error still prints.
const virtualConsole = new VirtualConsole();
virtualConsole.sendTo(console, { omitJSDOMErrors: true });
virtualConsole.on("jsdomError", (error) => {
  if (!error.message.startsWith("Not implemented: navigation")) console.error(error);
});
const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
  url: "http://localhost/",
  pretendToBeVisual: true,
  virtualConsole,
});
// jsdom has <dialog> without its modal methods; the Browse picker uses them.
{
  const proto = dom.window.HTMLDialogElement.prototype;
  proto.showModal ??= function () {
    this.setAttribute("open", "");
  };
  proto.close ??= function () {
    this.removeAttribute("open");
  };
}
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  NodeFilter: dom.window.NodeFilter,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  location: dom.window.location,
  history: dom.window.history,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  // jsdom has no CSS namespace; block lookups escape ids with it.
  CSS: { escape: (value) => String(value).replace(/["\\]/g, "\\$&") },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
// These tests read the library's list rows. The grid test clears this and
// opens the grid itself.
beforeEach(() => window.localStorage.setItem("nteract.pages.view", "list"));
const originalFetch = globalThis.fetch;
// The shell's own timers (build checks, session renewals) outlive a test;
// record them so the file can end.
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
let bundleDir = null;
after(async () => {
  if (globalThis.__pagesTestActiveRoot) {
    const root = globalThis.__pagesTestActiveRoot;
    globalThis.__pagesTestActiveRoot = null;
    await act(() => {
      root.unmount();
    });
  }
  for (const id of pending) {
    clearTimeout(id);
    clearInterval(id);
  }
  pending.clear();
  Object.assign(globalThis, timers);
  globalThis.fetch = originalFetch;
  delete globalThis.__pagesTestActiveRoot;
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./main.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [
    {
      name: "test-shell",
      setup(build) {
        // The card picture pass (card-backfill.ts) loads behind a rich card
        // and reaches the Page sync stack; these tests never run it.
        build.onResolve({ filter: /\/card-backfill\.ts$/ }, () => ({
          path: "card-backfill",
          namespace: "card-backfill-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "card-backfill-stub" }, () => ({
          contents: "export function startCardBackfill() { return { offer() {}, stop() {} }; }",
        }));
        // Share the catalog store with the fixture so a test can hold its
        // IndexedDB read independently of the server's dashboard listing.
        build.onResolve({ filter: /\/local-catalog\.ts$/ }, () => ({
          path: new URL("./local-catalog.ts", import.meta.url).href,
          external: true,
        }));
        // The editor chunk loads the WASM runtimes; the landing never needs it.
        build.onResolve({ filter: /\/page-editor\.ts$/ }, () => ({
          path: "page-editor",
          namespace: "stub",
        }));
        // Counts imports, so a test can tell whether a route loaded it.
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          resolveDir: path.dirname(fileURLToPath(import.meta.url)),
          contents:
            'export {watchDashboard} from "./dashboard-preview.ts";export {openPageWithRetry} from "./page-open.ts";\n' +
            // The rail's machine and tree order are real: Go to's levels run them.
            'export {initialRail, railHomeLevel, railTransition} from "./rail-machine.ts";export {projectTree} from "./projects.ts";\n' +
            'import { ProjectPages as RealProjectPages } from "./ProjectPages.tsx";\n' +
            'import { PageTitleInput as RealPageTitleInput } from "./PageTitleInput.tsx";\n' +
            'import { PageWorkspace as RealPageWorkspace } from "./PageWorkspace.tsx";\n' +
            "globalThis.__editorImports = (globalThis.__editorImports ?? 0) + 1;\n" +
            'if (globalThis.__editorFails) throw new TypeError("Failed to fetch dynamically imported module");\n' +
            "export function onRendererUnavailable() {}\n" +
            // A test that opens a Page supplies __openPage; others fail the open.
            "export const PageSession = { open: (id) => globalThis.__openPage ? globalThis.__openPage(id) : Promise.reject(new Error('No Page in this fixture')), create: () => globalThis.__createPage ? globalThis.__createPage() : Promise.reject(new Error('No Page in this fixture')) };\n" +
            // The rest of the editor's surface, from __editor when a test
            // installs a Page, else inert.
            "const pick = (name, fallback) => (...args) => (globalThis.__editor?.[name] ?? fallback)(...args);\n" +
            "export function prepareExecutableImage(img) { if (img) img.dataset.prepared = 'yes'; }\n" +
            "export const SaveStatus = pick('SaveStatus', () => null);\n" +
            "export const GoToPage = pick('GoToPage', () => null);\n" +
            "export const copyMarkdownAction = pick('copyMarkdownAction', () => null);\n" +
            "export const PageControls = pick('PageControls', () => null);\n" +
            "export const CommentsPanel = pick('CommentsPanel', () => null);\n" +
            "export const MarginThreads = pick('MarginThreads', () => null);\n" +
            "export const SourcesLine = pick('SourcesLine', () => null);\n" +
            "export const SubPages = pick('SubPages', () => null);\n" +
            "export const PageRail = pick('PageRail', () => null);\n" +
            "export const PageFootnotes = pick('PageFootnotes', () => null);\n" +
            "export const ProjectPages = pick('ProjectPages', RealProjectPages);\n" +
            "export const PageTitleInput = pick('PageTitleInput', RealPageTitleInput);\n" +
            "export const PageWorkspace = pick('PageWorkspace', RealPageWorkspace);\n" +
            "export const CommentPopover = pick('CommentPopover', () => null);\n" +
            "export const WordgardEditor = pick('WordgardEditor', () => null);\n" +
            "export const orderedBlockIds = pick('orderedBlockIds', () => []);\n" +
            "export const isEmptyPage = pick('isEmptyPage', () => false);\n" +
            "export const pageHeads = pick('pageHeads', () => []);\n" +
            "export const trackVisualViewport = pick('trackVisualViewport', () => () => {});\n" +
            "export const holdKeyboard = pick('holdKeyboard', () => () => {});\n" +
            "export const titleSnapshot = pick('titleSnapshot', () => null);\n" +
            "export const composingTitle = pick('composingTitle', () => false);",
          loader: "js",
        }));
        const realReactDomClient = pathToFileURL(require.resolve("react-dom/client")).href;
        build.onResolve({ filter: /^react-dom\/client$/ }, () => ({
          path: "react-dom-client-tracked",
          namespace: "react-dom-client-tracked",
        }));
        build.onLoad({ filter: /.*/, namespace: "react-dom-client-tracked" }, () => ({
          contents:
            `import * as client from ${JSON.stringify(realReactDomClient)};\n` +
            "export * from " +
            JSON.stringify(realReactDomClient) +
            ";\n" +
            "export function createRoot(container, options) {\n" +
            "  const root = client.createRoot(container, options);\n" +
            "  globalThis.__pagesTestActiveRoot = root;\n" +
            "  return root;\n" +
            "}\n",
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
});
bundleDir = mkdtempSync(path.join(tmpdir(), "pages-main-startup-"));
const bundlePath = path.join(bundleDir, "main.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].contents);
const bundleUrl = pathToFileURL(bundlePath).href;
const lifecycleListeners = [];
for (const [target, events] of [
  [window, ["popstate", "focus", "blur", "online", "pageshow"]],
  [document, ["visibilitychange"]],
]) {
  const add = target.addEventListener.bind(target);
  target.addEventListener = (type, listener, options) => {
    if (events.includes(type))
      lifecycleListeners.push(() => target.removeEventListener(type, listener, options));
    return add(type, listener, options);
  };
}
const { act } = await import("react");
let boots = 0;
let activeBoot = "";
const nativeReplaceState = history.replaceState.bind(history);
history.replaceState = (state, unused, url) => {
  const caller = new Error().stack?.match(/#(boot-\d+)\b/)?.[1];
  if (caller && caller !== activeBoot) return;
  return nativeReplaceState(state, unused, url);
};

/** Mount main.tsx once, with `session` answering /api/auth/session and
 * `tools` answering /api/tools operations (a value, or a function of the
 * arguments that returns one or a Response). `connect` answers /api/connect,
 * `paths` answers other paths by pathname, and `head` runs where theme.js
 * would, before the app script. */
async function boot(session, tools = {}, { connect, head, paths = {} } = {}) {
  // Unmount the previous boot's React tree and clear its timers so old
  // components and listeners don't accumulate across tests.
  if (globalThis.__pagesTestActiveRoot) {
    const prev = globalThis.__pagesTestActiveRoot;
    globalThis.__pagesTestActiveRoot = null;
    await act(() => {
      prev.unmount();
    });
  }
  for (const id of pending) {
    clearTimeout(id);
    clearInterval(id);
  }
  pending.clear();
  for (const remove of lifecycleListeners.splice(0)) remove();
  document.body.innerHTML = '<div id="root"></div>';
  const requests = [];
  // Each boot imports the bundle under its own URL fragment, so the caller's
  // stack names the boot as a backstop in case an async continuation outlives
  // unmount; any straggler request waits forever instead of reaching this
  // fixture's answers and request counts.
  const instance = `boot-${++boots}`;
  activeBoot = instance;
  let tagged = false;
  globalThis.fetch = async (url, init) => {
    const caller = new Error().stack?.match(/#(boot-\d+)\b/)?.[1];
    if (caller && caller !== instance) return new Promise(() => {});
    if (caller) tagged = true;
    const path = new URL(url, "http://localhost/").pathname;
    requests.push(path);
    if (path === "/api/auth/session") return session();
    if (path === "/api/connect" && connect) return connect(init);
    if (paths[path]) return paths[path]();
    if (path === "/api/tools") {
      const { operation, arguments: args } = JSON.parse(init.body);
      requests.push(operation);
      const answer = tools[operation];
      if (typeof answer === "function") {
        const value = await answer(args ?? {});
        return value instanceof Response ? value : Response.json(value);
      }
      if (answer) return Response.json(answer);
    }
    return Response.json({ error: "Not in this fixture" }, { status: 404 });
  };
  head?.();
  // A fresh module instance per boot: main.tsx renders at import.
  await act(() => import(`${bundleUrl}?${instance}#${instance}`));
  for (
    let i = 0;
    i < 20 && document.querySelector('[role="status"]')?.textContent === "Opening…";
    i++
  )
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  // The session check always goes out; if its stack lost the boot's name,
  // earlier boots would answer here again.
  assert.ok(tagged || requests.length === 0, "a request names the boot it came from");
  return {
    requests,
    banners: () =>
      [
        ...document.querySelectorAll(
          '.app-error[role=alert], .error[role=alert], [data-slot="notice"][data-tone="error"][role="alert"]',
        ),
      ].map((node) => node.textContent),
  };
}

/** The Page route the address shows, without its slug, which names nothing
 * and follows the Page's title. */
const shownPagePath = () => readPageRoute(location.href).path;

test("a first visit whose session check answers 401 lands signed out with no banner", async () => {
  const app = await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
  assert.ok(app.requests.includes("/api/auth/session"));
  assert.equal(document.querySelector("h1")?.textContent, "A place to write together.");
  assert.ok([...document.querySelectorAll("a")].some((link) => link.textContent === "Sign in"));
  assert.deepEqual(app.banners(), []);
  // A first-time visitor learns what this is and where agents start.
  assert.match(
    document.querySelector(".welcome p")?.textContent,
    /people and agents edit together/,
  );
  const connect = [...document.querySelectorAll("a")].find(
    (link) => link.textContent === "Connect an agent",
  );
  assert.equal(connect?.getAttribute("href"), "/connect");
  assert.equal(document.title, PRODUCT_NAME);
  assert.equal(document.querySelector(".brand")?.textContent, PRODUCT_NAME);
});

test("Sign in shows the wait at once, and Back brings the page as it was", async () => {
  await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
  const signIn = () =>
    [...document.querySelectorAll("a")].find((link) => link.textContent === "Sign in");
  const click = (init) =>
    act(async () => {
      const event = new window.MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      signIn().dispatchEvent(event);
      assert.equal(event.defaultPrevented, false, "the browser follows the link");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  await click({ metaKey: true });
  assert.ok(signIn(), "a new tab leaves this one alone");
  await click({});
  assert.equal(document.querySelector("main.session-gate")?.dataset.state, "pending");
  assert.equal(signIn(), undefined);
  const shown = (persisted) =>
    act(() => {
      window.dispatchEvent(Object.assign(new window.Event("pageshow"), { persisted }));
    });
  await shown(false);
  assert.equal(signIn(), undefined);
  await shown(true);
  assert.ok(signIn());
});

test("a signed-out visit to a Page link asks to sign in to that Page and returns to it", async () => {
  const pageId = "44444444-4444-4444-8444-444444444444";
  const address = `/p/${pageId}/shared?from=link#comment-1`;
  history.replaceState(null, "", address);
  try {
    await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
    assert.equal(document.querySelector("h1")?.textContent, "Sign in to open this Page.");
    // A reader that runs the script sees this view, not the shell's
    // <noscript>, so the agent pointers are here in prose.
    const agents = document.querySelector(".welcome-agents");
    assert.match(agents?.textContent ?? "", /^Connecting an agent\?/);
    assert.deepEqual(
      [...agents.querySelectorAll("a")].map((link) => link.getAttribute("href")),
      ["/llms.txt", "/connect"],
    );
    const signIn = [...document.querySelectorAll("a")].find(
      (link) => link.textContent === "Sign in",
    );
    assert.equal(
      signIn?.getAttribute("href"),
      `/api/auth/login?return_to=${encodeURIComponent(address)}`,
    );
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("sign-in preserves a shared fragment containing a backslash through return-path validation", async () => {
  const address = "/p/44444444-4444-4444-8444-444444444444/shared?from=link#section\\one";
  history.replaceState(null, "", address);
  try {
    await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
    const signIn = document.querySelector('a[href^="/api/auth/login"]');
    const returnTo = new URL(signIn.href).searchParams.get("return_to");
    const expected = address.replaceAll("\\", "%5C");
    assert.equal(returnTo, expected);
    assert.equal(safeReturnTo(returnTo, location.origin), expected);
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("a first visit that can't reach the server keeps the account unknown and offers reload", async () => {
  const app = await boot(
    () =>
      new Response("<!DOCTYPE html><title>503 | Cloudflare</title>", {
        status: 503,
        headers: { "Content-Type": "text/html" },
      }),
  );
  assert.equal(document.querySelector("h1")?.textContent, "Couldn't check your session");
  assert.equal(document.querySelector('a[href^="/api/auth/login"]'), null);
  const gate = document.querySelector("main.session-gate");
  assert.equal(gate?.dataset.state, "failed");
  const alert = gate?.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Couldn't check your session/);
  assert.match(
    alert?.textContent ?? "",
    /We haven’t confirmed who’s signed in yet\. Give it another go\./,
  );
  assert.equal(
    gate?.querySelector(".session-gate-actions button")?.textContent,
    "Reload this page",
  );
  assert.equal(gate?.querySelector("details summary")?.textContent, "What happened?");
  assert.equal(gate?.querySelector("details p")?.textContent, SERVER_UNREACHABLE_ACTION);
  const emblem = gate?.querySelector(".session-gate-emblem");
  assert.equal(emblem?.getAttribute("aria-hidden"), "true");
  assert.deepEqual(
    [...(emblem?.querySelectorAll("img") ?? [])].map((img) => img.getAttribute("alt")),
    ["", ""],
  );
  assert.ok(emblem?.querySelector(".session-gate-badge"));
  assert.deepEqual(app.banners(), []);
});

test("a slow first session check offers reload at the shared address, then settles signed out", async () => {
  const path = "/p/44444444-4444-4444-8444-444444444444/shared?from=link#comment-1";
  history.replaceState(null, "", path);
  let answer;
  const pending = new Promise((resolve) => {
    answer = resolve;
  });
  try {
    const app = await boot(() => pending);
    assert.equal(document.querySelector('[role="status"]')?.textContent, "Opening…");
    // index.html draws the same screen, so the app starting changes nothing.
    const shell = new window.DOMParser().parseFromString(
      withWaitingMark(await readFile(new URL("./index.html", import.meta.url), "utf8")),
      "text/html",
    );
    const drawn = (root) => {
      const screen = root.querySelector("main.session-gate").cloneNode(true);
      for (const node of screen.querySelectorAll("noscript")) node.remove();
      for (const link of screen.querySelectorAll("a")) link.replaceWith(link.textContent);
      const flat = root.createElement("div");
      flat.append(screen);
      return flat.innerHTML
        .replace(/<!--[^]*?-->/g, "")
        .replace(/\s+/g, " ")
        .replace(/> | </g, (gap) => gap.trim());
    };
    assert.equal(drawn(document), drawn(shell));
    assert.equal(document.querySelector('a[href^="/api/auth/login"]'), null);
    assert.equal(document.querySelector("main.session-gate")?.dataset.state, "pending");
    assert.equal(document.querySelector(".session-gate-badge"), null);
    assert.equal(document.querySelectorAll(".session-cursors > svg > path").length, 3);
    assert.equal(document.querySelector(".welcome a")?.href, `http://localhost${path}`);
    assert.deepEqual(app.banners(), []);
    await act(async () => {
      answer(Response.json({ identity: null, canWrite: false }));
    });
    assert.equal(document.querySelector("h1")?.textContent, "Sign in to open this Page.");
    assert.equal(document.querySelector(".session-cursors"), null);
    assert.equal(document.querySelector(".welcome a")?.textContent, "agent guide");
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("a pending session keeps the deployment's own marks as images", async () => {
  const meta = document.createElement("meta");
  meta.name = "pages-brand";
  const mark = "/brand-mark.svg?v=123";
  const markDark = "/brand-mark-dark.svg?v=456";
  meta.content = JSON.stringify({ mark, markDark });
  document.head.append(meta);
  try {
    await boot(() => new Promise(() => {}));
    const emblem = document.querySelector(".session-gate-emblem");
    assert.equal(emblem.querySelector("svg"), null);
    assert.deepEqual(
      [...emblem.querySelectorAll("img")].map((img) => img.getAttribute("src")),
      [mark, markDark],
    );
  } finally {
    meta.remove();
  }
});

test("a failed first session check can recover on the next visibility check", async () => {
  let unavailable = true;
  const app = await boot(() =>
    unavailable
      ? Response.json({ error: "Temporarily unavailable" }, { status: 503 })
      : Response.json({ identity: null, canWrite: false }),
  );
  assert.equal(document.querySelector("h1")?.textContent, "Couldn't check your session");
  assert.deepEqual(app.banners(), []);
  unavailable = false;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(document.querySelector("h1")?.textContent, "A place to write together.");
  assert.deepEqual(app.banners(), []);
});

const signedIn = () =>
  Response.json({ identity: { principal: "one", displayName: "Kyle" }, canWrite: true });
const catalog = {
  list_pages: { pages: [], next_cursor: null, principal: "one" },
  list_projects: { projects: [], next_cursor: null, principal: "one" },
};
const settle = async () => {
  for (let i = 0; i < 10; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("initial session error detail stays in disclosure while signed-in renewal banners remain", async () => {
  const initial = await boot(() =>
    Response.json({ error: "Storage is read-only" }, { status: 500 }),
  );
  assert.equal(
    document.querySelector("main.session-gate details p")?.textContent,
    "Storage is read-only",
  );
  assert.deepEqual(initial.banners(), []);

  let step = 0;
  const app = await boot(() => {
    if (step === 0) return signedIn();
    if (step === 1) return Response.json({ error: "Storage is read-only" }, { status: 500 });
    return Response.json({ error: "Session expired" }, { status: 401 });
  }, catalog);
  await settle();
  assert.deepEqual(app.banners(), []);
  step = 1;
  await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
  await settle();
  assert.deepEqual(app.banners(), ["Storage is read-only"]);
  step = 2;
  await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
  await settle();
  assert.deepEqual(app.banners(), [SESSION_ENDED]);
});

test("the lists import the editor once a session names an account, and never signed out", async () => {
  for (const path of ["/pages", "/projects", "/inbox"]) {
    history.replaceState(null, "", path);
    const before = globalThis.__editorImports ?? 0;
    await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
    await settle();
    assert.equal(globalThis.__editorImports ?? 0, before, `${path} signed out`);
    let answer;
    await boot(() => new Promise((resolve) => (answer = resolve)), catalog);
    assert.equal(globalThis.__editorImports ?? 0, before, `${path} before the session answers`);
    await act(() => answer(signedIn()));
    await settle();
    assert.equal(globalThis.__editorImports, before + 1, `${path} signed in`);
  }
});

test("/pages, /projects and /?project=<id> open the library that covers them, at its address", async () => {
  const project = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const listing = {
    ...catalog,
    list_projects: {
      projects: [{ project_id: project, title: "Tide Tables", role: "owner" }],
      next_cursor: null,
      principal: "one",
    },
  };
  for (const [path, address, heading] of [
    ["/pages", "/", "Home"],
    ["/projects/", "/", "Home"],
    ["/pages?q=road&sort=title", "/?q=road&sort=title", "Search results"],
    ["/pages?show=shared", "/?show=shared", "Shared with you"],
    [`/?project=${project}`, `/project/${project}`, "Tide Tables"],
    [`/pages?sort=title&project=${project}`, `/project/${project}?sort=title`, "Tide Tables"],
  ]) {
    history.replaceState(null, "", path);
    const entries = history.length;
    const before = globalThis.__editorImports ?? 0;
    const app = await boot(signedIn, listing);
    await settle();
    assert.equal(location.pathname + location.search, address, path);
    assert.equal(history.length, entries, `${path} is replaced, not pushed`);
    assert.match(document.querySelector("main h1")?.textContent ?? "", new RegExp(`^${heading}`));
    assert.equal(document.title, "Pages", `${path} tab title`);
    assert.ok(app.requests.includes("list_pages"), path);
    assert.ok(app.requests.includes("list_projects"), path);
    assert.equal(globalThis.__editorImports, before + 1, `${path} warms the editor`);
    assert.deepEqual(app.banners(), []);
  }
  history.replaceState(null, "", "/");
});

test("/inbox renders from the shell, keeps its filter in the address, and the library links to it", async () => {
  const inbox = (args) => ({
    threads:
      args.limit === 1
        ? []
        : [
            {
              page_id: "44444444-4444-4444-8444-444444444444",
              title: "Roadmap",
              source: "owned",
              page_truncated: false,
              thread_id: "t1",
              status: args.view === "resolved" ? "resolved" : "open",
              quote: "",
              opening: "Ship it?",
              message_count: 1,
              participating: false,
              actors: [],
              last: {
                message_id: "m1",
                created_at: "2026-11-30T12:00:00.000Z",
                author: { principal: "two", displayName: "Ada", driver: "browser" },
                preview: "Ship it?",
              },
              activity_seq: 3,
              unread: args.view !== "resolved",
            },
          ],
    cursor: 3,
    next_before: null,
    partial: false,
    unread: { total: 2, shared: 0, waiting: 1, pages: {} },
    principal: "one",
  });
  history.replaceState(null, "", "/inbox?view=resolved");
  try {
    const before = globalThis.__editorImports ?? 0;
    const app = await boot(signedIn, { ...catalog, list_comment_inbox: inbox });
    await settle();
    assert.equal(document.querySelector("main h1")?.textContent, "Inbox");
    assert.equal(document.title, "Inbox · Pages");
    assert.ok(app.requests.includes("list_comment_inbox"));
    assert.equal(
      document.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
      "Resolved",
    );
    assert.equal(globalThis.__editorImports, before + 1, "/inbox warms the editor");
    await act(() => [...document.querySelectorAll('[role="tab"]')][2].click());
    await settle();
    assert.equal(location.pathname + location.search, "/inbox?view=open");
    await act(() => document.querySelector("header a.brand").click());
    await settle();
    assert.equal(location.pathname, "/");
    const link = document.querySelector("header a.library-inbox");
    assert.equal(link?.getAttribute("aria-label"), "Inbox, 1 waiting on you");
    await act(() => link.click());
    await settle();
    assert.equal(location.pathname + location.search, "/inbox");
    assert.equal(document.querySelector("main h1")?.textContent, "Inbox");
    assert.equal(
      document.querySelector("header a.library-inbox")?.getAttribute("aria-current"),
      "page",
    );
    assert.deepEqual(app.banners(), []);
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("an inbox found unavailable from /inbox hides the library's Inbox without asking again", async () => {
  history.replaceState(null, "", "/inbox");
  try {
    const app = await boot(signedIn, {
      ...catalog,
      list_comment_inbox: () =>
        Response.json(
          { error: "The comment inbox is not available", code: "comment_inbox_unavailable" },
          { status: 404 },
        ),
    });
    await settle();
    assert.equal(
      document.querySelector(".inbox-state")?.textContent,
      "The comment inbox is not available here.",
    );
    const asked = app.requests.filter((name) => name === "list_comment_inbox").length;
    await act(() => document.querySelector("header a.brand").click());
    await settle();
    assert.equal(location.pathname, "/");
    assert.equal(document.querySelector("a.library-inbox"), null);
    assert.equal(
      app.requests.filter((name) => name === "list_comment_inbox").length,
      asked,
      "the library asks no doomed count",
    );
  } finally {
    history.replaceState(null, "", "/");
  }
});

test("every dashboard screen has one header: search, Inbox, the three links with the current one marked, and New", async () => {
  const listing = {
    ...catalog,
    list_pages: {
      pages: [{ page_id: "1a160b47-6df1-4983-81eb-489ca5a26812", title: "Roadmap" }],
      next_cursor: null,
      principal: "one",
    },
  };
  history.replaceState(null, "", "/");
  const before = globalThis.__editorImports ?? 0;
  await boot(signedIn, listing);
  await settle();
  assert.equal(document.querySelector("main h1")?.textContent, "Home 1 Loose Page");
  assert.ok(document.querySelector("main.library-home"), "Home shows at /");
  assert.equal(globalThis.__editorImports, before + 1);
  assert.equal(document.querySelector(".index-nav"), null, "no floating Pages/Projects pill nav");
  assert.equal(document.querySelector(".pages-trigger"), null, "no Browse pill on the dashboard");
  assert.ok(document.querySelector('header input[type="search"]'), "omni search lives in header");
  assert.ok(document.querySelector("header a.library-inbox"), "Inbox sits in the header corner");
  /** The header's links: each name, where it leads, and whether it is current. */
  const links = () =>
    [...document.querySelectorAll('header nav.home-lists[aria-label="Lists"] a')].map((link) => [
      link.textContent.trim(),
      link.getAttribute("href"),
      link.getAttribute("aria-current"),
    ]);
  const expected = (current) =>
    [
      ["Home", "/"],
      ["Shared with you", "/?show=shared"],
      ["Trash", "/trash"],
    ].map(([name, href]) => [name, href, name === current ? "page" : null]);
  assert.deepEqual(links(), expected("Home"), "wide viewports place the links in the header");
  assert.equal(markup("main nav.home-lists"), null, "no second copy inside main");
  /** The header's New menu, and no other way to make a Page or a Project. */
  const newMenu = () => {
    const menu = document.querySelector("header details.header-new");
    assert.equal(menu?.querySelector("summary")?.textContent.trim(), "New");
    assert.deepEqual(
      [...menu.querySelectorAll(".menu-popover button")].map((item) => item.textContent.trim()),
      ["Page", "Project"],
    );
    assert.equal(
      [...document.querySelectorAll("main button")].some(
        (button) => button.textContent.trim() === "New Page",
      ),
      false,
      "no second New Page in the screen",
    );
  };
  newMenu();
  assert.equal(markup('[role="group"][aria-label="Show"]'), null, "Home has no tab row");
  for (const label of ["Display", "Sort"])
    assert.ok(markup(`main [role="group"][aria-label="${label}"]`), `Home has ${label}`);
  assert.equal(markup('[role="group"][aria-label="Group by"]'), null, "Home has no Group by");
  // A list groups too.
  history.pushState(null, "", "/?show=owned");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await until(() => document.querySelector('[role="group"][aria-label="Group by"]'));
  assert.match(document.querySelector("main h1")?.textContent, /^Your Pages/);
  assert.equal(markup("main.library-home"), null);
  assert.deepEqual(links(), expected(null), "Your Pages is none of the three");
  newMenu();
  assert.equal(document.querySelector("main a.index-back-link")?.getAttribute("href"), "/");
  assert.equal(
    document.querySelector('[aria-label="List view"]').getAttribute("aria-pressed"),
    "true",
  );
  for (const [address, current] of [
    ["/?show=shared", "Shared with you"],
    ["/trash", "Trash"],
    ["/projects", "Home"],
    ["/inbox", null],
    ["/", "Home"],
  ]) {
    history.pushState(null, "", address);
    await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
    await settle();
    assert.deepEqual(links(), expected(current), address);
    newMenu();
  }
});

test("New says where its Page lands in a Project's listing, and offers none while that is unknown", async () => {
  const project = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const page = () => document.querySelector("header details.header-new .menu-popover button");
  const listing = (list_projects) => ({
    list_pages: { pages: [], next_cursor: null, principal: "one" },
    list_projects,
  });
  const listed = (role) => ({
    projects: [{ project_id: project, title: "Tide Tables", role }],
    next_cursor: null,
    principal: "one",
  });
  for (const [role, label] of [
    ["owner", "Page in Tide Tables"],
    ["editor", "Page in Tide Tables"],
    ["commenter", "Loose Page"],
    ["viewer", "Loose Page"],
  ]) {
    history.replaceState(null, "", `/?project=${project}`);
    await boot(signedIn, listing(listed(role)));
    await settle();
    assert.equal(page().textContent.trim(), label, role);
    assert.equal(page().disabled, false, role);
    assert.equal(
      document.querySelector('header nav.home-lists a[aria-current="page"]'),
      null,
      "a Project's listing is none of the header's links",
    );
  }
  // list_projects is still out: the role is unknown, so no Page is offered.
  const held = deferredAnswer();
  history.replaceState(null, "", `/?project=${project}`);
  await boot(
    signedIn,
    listing(() => held.promise),
  );
  await settle();
  assert.equal(page().textContent.trim(), "Checking access…");
  assert.equal(page().disabled, true, "while Projects load");
  held.resolve(Response.json(listed("owner")));
  await settle();
  assert.equal(page().textContent.trim(), "Page in Tide Tables");
  assert.equal(page().disabled, false);
  // It failed: still unknown.
  history.replaceState(null, "", `/?project=${project}`);
  await boot(
    signedIn,
    listing(() => Response.json({ error: "Unavailable" }, { status: 503 })),
  );
  await settle();
  assert.equal(page().disabled, true, "after list_projects failed");
  assert.equal(page().textContent.trim(), "Page unavailable");
  // Off a Project's listing the Page is in no Project.
  history.replaceState(null, "", "/");
  await boot(signedIn, listing(listed("viewer")));
  await settle();
  assert.equal(page().textContent.trim(), "Page");
  assert.equal(page().disabled, false);
});

test("a compact dashboard puts its links on a line above the screen, and header Connect agent tracks session grants", async () => {
  const listing = {
    ...catalog,
    list_pages: {
      pages: [{ page_id: "1a160b47-6df1-4983-81eb-489ca5a26812", title: "Roadmap" }],
      next_cursor: null,
      principal: "one",
    },
  };
  const previousMatchMedia = globalThis.matchMedia;
  const listeners = new Map();
  let compact = true;
  globalThis.matchMedia = (query) => ({
    get matches() {
      return query === "(max-width: 1024px)" ? compact : false;
    },
    addEventListener(_type, fn) {
      const set = listeners.get(query) ?? new Set();
      set.add(fn);
      listeners.set(query, set);
    },
    removeEventListener(_type, fn) {
      listeners.get(query)?.delete(fn);
    },
  });
  let connected = false;
  history.replaceState(null, "", "/");
  try {
    await boot(
      () =>
        Response.json({
          identity: { principal: "one", displayName: "One" },
          canWrite: true,
          accountControls: true,
          hasConnectedAgent: connected,
        }),
      listing,
    );
    await settle();
    assert.equal(
      document.querySelector("header nav.home-lists"),
      null,
      "compact viewports drop list links out of the header",
    );
    assert.ok(
      document.querySelector("nav.home-lists.dashboard-lists"),
      "compact viewports put the links on a line of their own",
    );
    assert.equal(
      document.querySelector('nav.dashboard-lists a[aria-current="page"]')?.textContent.trim(),
      "Home",
    );
    history.pushState(null, "", "/trash");
    await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
    await settle();
    assert.equal(
      document.querySelector('nav.dashboard-lists a[aria-current="page"]')?.textContent.trim(),
      "Trash",
      "on every dashboard screen",
    );
    history.pushState(null, "", "/");
    await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
    await settle();
    const connect = document.querySelector("header a.header-connect-link");
    assert.ok(connect, "Connect agent shows when no agent grant is active");
    assert.equal(connect.getAttribute("href"), "/connect");
    assert.equal(connect.getAttribute("target"), "_blank");

    // Expanding past the breakpoint moves list links back into the header.
    compact = false;
    await act(() => {
      for (const fn of listeners.get("(max-width: 1024px)") ?? []) fn();
    });
    assert.ok(document.querySelector("header nav.home-lists"));
    assert.equal(document.querySelector("nav.dashboard-lists"), null);

    // Once the account connects an agent and returns to the tab, the header CTA hides.
    connected = true;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
    await until(() => document.querySelector("header a.header-connect-link") === null);
    assert.equal(document.querySelector("header a.header-connect-link"), null);
  } finally {
    globalThis.matchMedia = previousMatchMedia;
  }
});

test("?grid=1 opens the library on the grid; a no-query reload keeps the stored choice", async () => {
  const listing = {
    ...catalog,
    list_pages: {
      pages: [{ page_id: "1a160b47-6df1-4983-81eb-489ca5a26812", title: "Roadmap" }],
      next_cursor: null,
      principal: "one",
    },
  };
  window.localStorage.removeItem("nteract.pages.view");
  window.localStorage.removeItem("pages.grid");
  try {
    history.replaceState(null, "", "/?show=owned&grid=1");
    await boot(signedIn, listing);
    await settle();
    assert.ok(document.querySelector('ul.index-grid[aria-label="No date"]'), "the grid shows");
    const toggle = document.querySelector('[role="group"][aria-label="Display"]');
    assert.equal(
      toggle.querySelector('[aria-label="Grid view"]').getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(location.pathname + location.search, "/?show=owned", "the library's own address");
    assert.equal(window.localStorage.getItem("nteract.pages.view"), "grid");
    // The preference survives without the query or a stored flag.
    await boot(signedIn, listing);
    await settle();
    assert.ok(document.querySelector(".index-grid"));
    assert.ok(document.querySelector('[role="group"][aria-label="Display"]'));
    await act(() => document.querySelector('[aria-label="List view"]').click());
    assert.equal(window.localStorage.getItem("nteract.pages.view"), "list");
    await boot(signedIn, listing);
    await settle();
    assert.equal(document.querySelector(".index-grid"), null);
    assert.equal(
      document.querySelector('[aria-label="List view"]').getAttribute("aria-pressed"),
      "true",
    );
  } finally {
    window.localStorage.removeItem("nteract.pages.view");
    window.localStorage.removeItem("pages.grid");
    history.replaceState(null, "", "/");
  }
});

test("a library choice pushes the address, and Back restores the view", async () => {
  const listed = {
    ...catalog,
    list_pages: {
      pages: [{ page_id: "1a160b47-6df1-4983-81eb-489ca5a26812", title: "Roadmap" }],
      next_cursor: null,
    },
  };
  const heading = () => document.querySelector("main h1")?.firstChild?.textContent;
  // Home's link to Shared with you is a choice at /.
  history.replaceState(null, "", "/");
  const home = await boot(signedIn, listed);
  await settle();
  await click(document.querySelector('nav.home-lists a[href="/?show=shared"]'));
  await settle();
  assert.equal(location.pathname + location.search, "/?show=shared");
  assert.equal(heading(), "Shared with you");
  assert.equal(
    document.activeElement,
    document.querySelector("main h1"),
    "the link left with Home, so the list's heading takes the keyboard",
  );
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/", "Back");
  assert.ok(document.querySelector("main.library-home"), "Back restores Home");
  history.forward();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=shared", "Forward");
  assert.equal(heading(), "Shared with you");
  // Its Home link is the way back, as a new entry.
  await click(document.querySelector("main a.index-back-link"));
  await settle();
  assert.equal(location.pathname + location.search, "/");
  assert.ok(document.querySelector("main.library-home"));
  assert.deepEqual(home.banners(), []);

  // Shared with you is a destination. Following it from a search drops a
  // previous search and sort, just like opening its link in a new tab.
  history.replaceState(null, "", "/?q=road&sort=title");
  await boot(signedIn, listed);
  await settle();
  await click(document.querySelector('nav.home-lists a[href="/?show=shared"]'));
  await settle();
  assert.equal(location.pathname + location.search, "/?show=shared");
  assert.equal(heading(), "Shared with you");

  // A sort is a choice on a list.
  history.replaceState(null, "", "/?show=owned");
  const pages = await boot(signedIn, listed);
  await settle();
  const sortPressed = () =>
    document.querySelector('.library-sort-switch button[aria-pressed="true"]').textContent;
  await click(
    [...document.querySelectorAll(".library-sort-switch button")].find(
      (button) => button.textContent === "Title",
    ),
  );
  await settle();
  assert.equal(sortPressed(), "Title");
  assert.equal(location.pathname + location.search, "/?show=owned&sort=title");
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned", "a list: Back");
  assert.equal(sortPressed(), "Last activity", "Back restores the order");
  history.forward();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned&sort=title", "a list: Forward");
  assert.equal(sortPressed(), "Title");
  assert.deepEqual(pages.banners(), []);
  history.replaceState(null, "", "/");
});

test("a Page opened from a search keeps its address when the editor fails to load", async () => {
  const pageId = "1a160b47-6df1-4983-81eb-489ca5a26812";
  history.replaceState(null, "", "/");
  globalThis.__editorFails = true;
  try {
    await boot(signedIn, {
      ...catalog,
      list_pages: { pages: [{ page_id: pageId, title: "Roadmap" }], next_cursor: null },
    });
    await settle();
    const input = document.querySelector('input[type="search"]');
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(
        input,
        "road",
      );
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(() =>
      document
        .querySelector("form[role=search]")
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
    );
    await settle();
    assert.equal(location.pathname + location.search, "/?q=road");
    const row = pageLinks().find((link) => linkTitle(link) === "Roadmap");
    await act(() => {
      row.dispatchEvent(
        new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    await settle();
    // Reload reloads this address, so it must still name the Page.
    assert.equal(shownPagePath(), `/p/${pageId}`);
    assert.ok(document.querySelector(".build-update[role=alert]"), "the reload banner shows");
    // The listing behind the banner kept the search that was typed.
    assert.equal(document.querySelector("main h1")?.textContent, "Search results");
    assert.equal(document.querySelector('input[type="search"]').value, "road");
    // Back returns to that search, and from there the address follows it again.
    history.back();
    await settle();
    assert.equal(location.pathname + location.search, "/?q=road");
    assert.equal(document.querySelector('input[type="search"]').value, "road");
  } finally {
    globalThis.__editorFails = false;
  }
});

// What each library visit costs on the wire, counted at /api/tools.
const ROADMAP = "1a160b47-6df1-4983-81eb-489ca5a26812";
/** list_pages and list_projects calls in `requests` from `from` on. */
const listings = (requests, from = 0) => {
  const made = requests.slice(from);
  return {
    list_pages: made.filter((name) => name === "list_pages").length,
    list_projects: made.filter((name) => name === "list_projects").length,
  };
};
/** A catalog whose library listing waits on `gate.promise` while it is set.
 * list_pages answers for `who.current` with `pages`; a call without a limit
 * (the retry authority before a write) never waits. `gate.refuse` answers
 * the listing 401 instead. */
const gatedCatalog = (
  gate,
  { who = { current: "one" }, pages = [{ page_id: ROADMAP, title: "Roadmap" }] } = {},
) => ({
  ...catalog,
  list_pages: async (args) => {
    if (args.limit && gate.promise) await gate.promise;
    if (args.limit && gate.refuse)
      return Response.json({ error: "Sign in required", code: "unauthenticated" }, { status: 401 });
    return { pages, next_cursor: null, principal: who.current };
  },
});
/** The links that open a Page: a row or a grid card, on Home or a list. */
const PAGE_LINKS = "a.index-row-link, a.index-card-link";
const linkTitle = (link) => (link.querySelector(".index-card-title") ?? link).textContent;
const pageLinks = () => [...document.querySelectorAll(PAGE_LINKS)];
/** The titles on screen, each once. */
const rows = () => [...new Set(pageLinks().map(linkTitle))];
/** The start of what `selector` matches, or null. Assert on this, not on the
 * element: a failing assertion holding a jsdom node makes the test runner
 * serialize the whole DOM, which hangs the file instead of naming the test. */
/** New Page: the first choice of the header's New menu. */
const newPage = () => document.querySelector("header details.header-new .menu-popover button");
/** New Project: the second choice of the header's New menu. */
const newProject = () =>
  [...document.querySelectorAll("header details.header-new .menu-popover button")].find(
    (item) => item.textContent.trim() === "Project",
  );
const markup = (selector) => document.querySelector(selector)?.outerHTML.slice(0, 200) ?? null;
const click = (element) =>
  act(() => {
    element.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });

test("a cold library visit lists once and asks list_projects once, at / and a list", async () => {
  for (const base of ["/", "/?show=owned"]) {
    history.replaceState(null, "", base);
    const app = await boot(signedIn, gatedCatalog({}));
    await settle();
    assert.deepEqual(rows(), ["Roadmap"], base);
    assert.deepEqual(listings(app.requests), { list_pages: 1, list_projects: 1 }, base);
  }
  history.replaceState(null, "", "/");
});

test("/ keeps its view in the canonical address", async () => {
  history.replaceState(null, "", "/?sort=activity&show=everyone&group=project&q=%20");
  await boot(signedIn, catalog);
  await settle();
  assert.equal(location.pathname + location.search, "/?group=project");
  history.replaceState(null, "", "/");
});

test("Back and Forward over a grouping ask for nothing", async () => {
  history.replaceState(null, "", "/?show=owned");
  const app = await boot(signedIn, gatedCatalog({}));
  await settle();
  const from = app.requests.length;
  const groupButton = (label) =>
    [...document.querySelectorAll('[role="group"][aria-label="Group by"] button')].find(
      (item) => item.textContent === label,
    );
  await click(groupButton("By Project"));
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned&group=project");
  const control = groupButton("By Project");
  control.focus();
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.equal(
    document.querySelector(".library-group-heading")?.dataset.accent,
    "date",
    "Back restores default date grouping",
  );
  history.forward();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned&group=project");
  assert.equal(
    document.querySelector(".library-group-heading")?.dataset.accent,
    "items",
    "the Project groups come back",
  );
  await click(groupButton("By Project"));
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned&group=none");
  assert.equal(markup(".library-group"), null);
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned&group=project");
  assert.ok(document.querySelector(".library-group"));
  assert.deepEqual(listings(app.requests, from), { list_pages: 0, list_projects: 0 });
  assert.equal(document.activeElement, control, "focus stays on the control");
  history.replaceState(null, "", "/");
});

test("Back from a Page paints the library from memory and lists it once", async (t) => {
  t.after(() => delete globalThis.__openPage);
  // The Page open never finishes, so the library leaves the screen.
  globalThis.__openPage = () => new Promise(() => {});
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  const app = await boot(signedIn, gatedCatalog(gate));
  await settle();
  const row = pageLinks().find((link) => linkTitle(link) === "Roadmap");
  await click(row);
  await settle();
  // The row knew the title: the address carries its slug from the click on,
  // though the Page never opens.
  assert.equal(location.pathname, `/p/${ROADMAP}/Roadmap`);
  assert.equal(markup(".library-view"), null, "the library left the screen");
  const from = app.requests.length;
  let release;
  gate.promise = new Promise((resolve) => (release = resolve));
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.deepEqual(rows(), ["Roadmap"], "the rows paint before list_pages answers");
  assert.equal(markup(".index-status[role=status]"), null, "no Loading…");
  release();
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
  assert.deepEqual(listings(app.requests, from), { list_pages: 1, list_projects: 1 });
  history.replaceState(null, "", "/");
});

// A Page whose host refuses its format shows a stopped screen
// (UnopenedPage.tsx). It is what the Page route shows: every route change
// leaves it, and it never stays over the library.
test("the stopped screen for a Page in an unopened format leaves with its route", async (t) => {
  t.after(() => delete globalThis.__openPage);
  globalThis.__openPage = () =>
    Promise.reject(
      Object.assign(Error("This Page is stored in a format this version of Pages doesn't open."), {
        status: 409,
        code: "document_format_unsupported",
      }),
    );
  history.replaceState(null, "", "/?show=owned");
  await boot(signedIn, gatedCatalog({}), {
    paths: {
      "/api/access": () =>
        Response.json({ access: { role: "owner", canRead: true, canDelete: true } }),
    },
  });
  await settle();
  const stopped = () => document.querySelector("main.unopened-page")?.dataset.state ?? null;
  const open = () => click(pageLinks().find((l) => linkTitle(l) === "Roadmap"));
  await open();
  await settle();
  assert.equal(shownPagePath(), `/p/${ROADMAP}`);
  assert.equal(stopped(), "owner");
  assert.deepEqual(rows(), [], "the library left the screen");
  // Back to the library: the stopped screen goes with its Page.
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.equal(stopped(), null);
  assert.deepEqual(rows(), ["Roadmap"]);
  // Forward to the Page again shows it again.
  history.forward();
  await settle();
  assert.equal(shownPagePath(), `/p/${ROADMAP}`);
  assert.equal(stopped(), "owner");
  // An address that isn't a Page link leaves it too.
  history.pushState(null, "", "/p/not-a-page");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(stopped(), null);
  history.replaceState(null, "", "/");
});

test("the stopped screen asks the host again for an account that signs in over it", async (t) => {
  t.after(() => delete globalThis.__openPage);
  globalThis.__openPage = () =>
    Promise.reject(
      Object.assign(Error("Refused"), { status: 409, code: "document_format_unsupported" }),
    );
  const who = { current: "one" };
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(accountSession(who), catalog, {
    paths: {
      "/api/access": () =>
        Response.json({ access: { canRead: true, canDelete: who.current === "one" } }),
    },
  });
  await settle();
  const stopped = () => document.querySelector("main.unopened-page")?.dataset.state ?? null;
  assert.equal(stopped(), "owner");
  who.current = "two";
  await sessionCheck();
  assert.equal(shownPagePath(), `/p/${ROADMAP}`);
  assert.equal(stopped(), "reader", "the other account is asked, and isn't the owner");
  history.replaceState(null, "", "/");
});

// The boot preview in the real shell: the head script's discovery, the
// session check, and an editor whose Page open never finishes, so the shell
// stays in "Opening" where the preview may show.
const { startEarlyConnect } = await import("./early-session.ts");
const PREVIEW_PAGE = "5f0c4a5e-6c1e-4b0e-9a8f-0d0d4c5e6f70";
const SECRET = "Only Alice can read this.";
const accountSession = (who) => () =>
  Response.json({ identity: { principal: who.current, displayName: who.current }, canWrite: true });
const previewAnswer = (principal) =>
  Response.json({
    page_id: PREVIEW_PAGE,
    identity: { principal, displayName: principal },
    access: { canRead: true },
    preview: {
      title: "Private plan",
      blocks: [{ id: "b1", content: [["p", {}, SECRET]] }],
      truncated: false,
    },
  });
const showing = () =>
  !!document.querySelector(".page-preview") || document.body.textContent.includes(SECRET);
/** Boot on the Page route with the head script's discovery waiting on `answer`. */
async function bootPreview(who, answer) {
  history.replaceState(null, "", `/p/${PREVIEW_PAGE}`);
  // The open takes the early request, as openConnection does, and then waits.
  globalThis.__openPage = () => {
    delete globalThis.__pagesEarlyConnect;
    return new Promise(() => {});
  };
  await boot(accountSession(who), catalog, {
    connect: () => answer.promise,
    head: () => startEarlyConnect(globalThis),
  });
}
const sessionCheck = async () => {
  // A visible tab rechecks the session (browser-session.ts).
  await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
  await settle();
};
function deferredAnswer() {
  let resolve;
  const promise = new Promise((yes) => (resolve = yes));
  return { promise, resolve };
}

test("the shell shows the boot preview to the account the host answered for", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const who = { current: "alice" };
  const answer = deferredAnswer();
  await bootPreview(who, answer);
  await settle();
  assert.equal(showing(), false, "nothing before the host answers");
  assert.equal(document.querySelector('[role="status"]')?.textContent, "Opening…");
  answer.resolve(previewAnswer("alice"));
  await settle();
  assert.ok(document.querySelector(".page-preview"), "the preview shows");
  assert.ok(document.body.textContent.includes(SECRET));
});

test("a Project boot preview reads figures from its authorized content Page without changing the route", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const route = `/project/${PROJECT}?doc=1`;
  history.replaceState(null, "", route);
  globalThis.__openPage = () => new Promise(() => {});
  const answer = deferredAnswer();
  const who = { current: "one" };
  await boot(
    accountSession(who),
    {
      ...catalog,
      get_project: {
        project_id: PROJECT,
        document_id: PREVIEW_PAGE,
        title: "Figures",
        role: "owner",
      },
    },
    {
      connect: () => answer.promise,
      head: () => startEarlyConnect(globalThis),
    },
  );
  const asset_id = "a".repeat(64);
  answer.resolve(
    Response.json({
      page_id: PREVIEW_PAGE,
      identity: { principal: "one" },
      access: { canRead: true },
      previewHeads: ["b".repeat(64)],
      documentId: "doc",
      preview: {
        title: "Figures",
        blocks: [{ id: "b1", content: [["figure", { "data-view": "plot" }, "plot"]] }],
      },
      view_snapshots: { plot: { light: { asset_id, width: 720, height: 400 } } },
    }),
  );
  await settle();
  assert.ok(document.querySelector(".page-preview .preview-view"));
  assert.equal(
    document.querySelector(".page-preview .preview-view img")?.getAttribute("src"),
    `/api/pages/${PREVIEW_PAGE}/assets/${asset_id}`,
  );
  assert.equal(location.pathname + location.search, route);
  who.current = "bob";
  await sessionCheck();
  assert.equal(document.querySelector(".page-preview img"), null);
});

test("an account change after the preview showed hides it for the rest of the load", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const who = { current: "alice" };
  const answer = deferredAnswer();
  await bootPreview(who, answer);
  answer.resolve(previewAnswer("alice"));
  await settle();
  assert.equal(showing(), true);
  // Another tab signs in as Bob; this tab's next session check sees it.
  who.current = "bob";
  await sessionCheck();
  assert.equal(showing(), false, "Bob never sees Alice's preview");
  // Switching back in this load doesn't bring it back.
  who.current = "alice";
  await sessionCheck();
  assert.equal(showing(), false);
});

test("an account change before the preview resolves ignores the late answer", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const who = { current: "alice" };
  const answer = deferredAnswer();
  await bootPreview(who, answer);
  await settle();
  who.current = "bob";
  await sessionCheck();
  answer.resolve(previewAnswer("alice"));
  await settle();
  assert.equal(showing(), false);
});

test("navigating away and back to the Page doesn't bring the boot preview back", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const who = { current: "alice" };
  const answer = deferredAnswer();
  await bootPreview(who, answer);
  answer.resolve(previewAnswer("alice"));
  await settle();
  assert.equal(showing(), true);
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(showing(), false);
  history.back();
  await settle();
  assert.equal(shownPagePath(), `/p/${PREVIEW_PAGE}`);
  assert.equal(document.querySelector('[role="status"]')?.textContent, "Opening…");
  assert.equal(showing(), false);
});

// What the shell remembers for an account (the library's first pages and the
// account's Projects) and the edits that change it, through the real shell.
const { BehaviorSubject } = await import("rxjs");
const { RECOVERY_RERUNS } = await import("./signed-out-recovery.ts");
const { CHECK_FAILED_MESSAGE, SAME_ACCOUNT_MESSAGE, SIGNED_OUT_MESSAGE } =
  await import("./picker-walk.ts");
const { createElement, useEffect } = await import("react");
const PLAN = "2b160b47-6df1-4983-81eb-489ca5a26812";
const PROJECT = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
const ROADMAP_AND_PLAN = [
  { page_id: ROADMAP, title: "Roadmap" },
  { page_id: PLAN, title: "Plan" },
];
/** A Page session the shell can install: it owns the Page, reads only, and
 * holds `title`. `rename` changes the title as an edit would. */
function fakeSession(pageId, principal, title, { draft = false } = {}) {
  const phase = new BehaviorSubject({ name: "open" });
  const sources = new BehaviorSubject({});
  const doc = { title };
  const listeners = new Set();
  const close = async () => phase.next({ name: "closed" });
  return {
    pageId,
    identity: { principal, displayName: principal },
    doc,
    alive: true,
    phase$: { snapshot: () => phase.value, state$: phase },
    pageSources: { snapshot: () => sources.value, sources$: sources.asObservable() },
    sources: { demand: () => () => {} },
    canWrite: false,
    canComment: false,
    canDelete: true,
    canRestore: false,
    hidden: false,
    authRequired: false,
    accessReloadRequired: false,
    recoveryPending: false,
    // A draft made in this tab registers later (`register`); until then
    // read_page can't find it.
    localPage: draft ? { registration: {}, registered: false } : { registered: true },
    connection: draft ? null : {},
    status: "saved",
    statusKey: "saved",
    saveState: "saving",
    savedHeads: [],
    snapshot: () => ({ page_id: pageId, title: doc.title, blocks: [], comments: [] }),
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    watchCommentDrafts() {},
    listRecoveries: async () => [],
    retryConnection: async () => {},
    leave: close,
    close,
    closeSettled: async () => {},
    rename(next) {
      doc.title = next;
      for (const listener of listeners) listener();
    },
    // Another account's session answer leaves this Page waiting to sign in
    // again, as a real session does.
    acceptAuthentication(result) {
      if (result.identity?.principal === principal) {
        this.authRequired = false;
        return true;
      }
      this.authRequired = true;
      return false;
    },
    register() {
      this.localPage = { ...this.localPage, registered: true };
      this.connection = {};
      for (const listener of listeners) listener();
    },
  };
}
/** The page menu as plain buttons, one per action. */
const editorSurface = {
  PageControls: ({ actions }) =>
    createElement(
      "div",
      { className: "fake-page-actions" },
      actions.map((action) =>
        createElement(
          "button",
          { key: action.key, "data-group": action.group, onClick: action.run },
          action.label,
        ),
      ),
    ),
};

test("a lasting outage shows a sticky warning and hides the saved indicator until recovery", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  const session = fakeSession(ROADMAP, "one", "Outage fixture");
  session.problem = PAGE_RECONNECTING;
  globalThis.__openPage = async () => session;
  globalThis.__editor = {
    ...editorSurface,
    SaveStatus: ({ statusKey }) =>
      createElement("span", { className: "fixture-status" }, statusKey),
  };
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, { ...catalog, read_page: { breadcrumbs: [] } });
  await settle();
  const strip = '.status-stack > [data-variant="strip"][data-tone="warning"][role="alert"]';
  assert.equal(document.querySelector(strip)?.textContent, PAGE_RECONNECTING);
  assert.equal(document.querySelector(".fixture-status"), null);
  await act(() => {
    session.statusKey = "saving";
    session.rename("Offline edit");
  });
  assert.equal(document.querySelector(strip)?.textContent, PAGE_RECONNECTING);
  assert.equal(document.querySelector(".fixture-status")?.textContent, "saving");
  for (const [canWrite, canComment, expected] of [
    [true, true, "Reconnecting… You and others may not see each other’s latest edits yet."],
    [
      false,
      true,
      "Reconnecting… You may not see the latest edits, and others may not see your comments yet.",
    ],
    [false, false, "Reconnecting… You may not see the latest edits yet."],
  ]) {
    await act(() => {
      Object.assign(session, {
        problem: PAGE_RECONNECTING,
        canWrite,
        canComment,
        statusKey: "saved",
      });
      session.rename("Reconnecting");
    });
    assert.equal(document.querySelector(strip)?.textContent, expected);
    assert.equal(document.querySelector(".fixture-status"), null);
  }
  await act(() => {
    session.problem = "";
    session.statusKey = "saved";
    session.rename("Recovered");
  });
  assert.equal(document.querySelector(strip), null);
  assert.equal(document.querySelector(".fixture-status")?.textContent, "saved");
});

test("comment close returns focus only while the closing interaction still owns it", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  let close;
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, onClose }) => {
      close = onClose;
      return open
        ? createElement(
            "div",
            { id: "page-comments" },
            createElement("button", { id: "fixture-close", onClick: onClose }, "Close fixture"),
          )
        : null;
    },
  };
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Focus fixture");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, { ...catalog, read_page: { breadcrumbs: [] } });
  await settle();
  const trigger = document.querySelector('[aria-label="Comments"]');
  assert.ok(trigger);
  const raf = globalThis.requestAnimationFrame,
    frames = [];
  globalThis.requestAnimationFrame = (callback) => (frames.push(callback), frames.length);
  t.after(() => (globalThis.requestAnimationFrame = raf));
  const flush = async () => {
    await act(() => {
      for (const callback of frames.splice(0)) callback(0);
    });
  };
  const open = async () => {
    await click(trigger);
    await flush();
  };
  await open();
  const closeButton = document.querySelector("#fixture-close");
  closeButton.focus();
  await act(() => close());
  await flush();
  assert.ok(document.activeElement === trigger, "ordinary close returns trigger focus");

  await open();
  trigger.focus(); // Native modal close already returned focus.
  await act(() => close());
  const editable = document.body.appendChild(document.createElement("div"));
  editable.contentEditable = "true";
  editable.tabIndex = 0;
  editable.textContent = "fox";
  editable.focus();
  const range = document.createRange();
  range.selectNodeContents(editable);
  document.getSelection().removeAllRanges();
  document.getSelection().addRange(range);
  await flush();
  assert.ok(document.activeElement === editable, "editor focus acquired before the frame survives");
  assert.equal(document.getSelection().toString(), "fox");

  await open();
  await act(() => close());
  const other = document.body.appendChild(document.createElement("button"));
  other.focus();
  await flush();
  assert.ok(document.activeElement === other, "another control keeps focus");

  await open();
  other.focus(); // Native Escape+Tab can move focus before the close event arrives.
  await act(() => close());
  await flush();
  assert.ok(document.activeElement === other, "control focused before onClose keeps focus");

  await open();
  editable.focus();
  document.getSelection().removeAllRanges();
  document.getSelection().addRange(range);
  await act(() => close());
  await flush();
  assert.ok(document.activeElement === editable, "editor focused before onClose keeps focus");
  assert.equal(document.getSelection().toString(), "fox");

  other.focus();
  await act(() => close());
  await flush();
  assert.ok(document.activeElement === other, "absent panel cannot claim outside focus");

  await open();
  trigger.focus();
  await act(() => close());
  await click(trigger); // Reopen before the old frame.
  const reopened = document.querySelector("#fixture-close");
  reopened.focus();
  await flush();
  assert.ok(document.activeElement === reopened, "reopened dialog keeps focus");
  await act(() => close());
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  assert.equal(trigger.isConnected, false);
  other.focus();
  await flush();
  assert.ok(document.activeElement === other, "detached trigger is harmless");
  editable.remove();
  other.remove();
});
/** A thread on a block of the Page, as ?thread= names it. */
const LINKED_THREAD = Object.freeze({
  id: "t1",
  state: "open",
  target: { kind: "block", blockId: "b1" },
  messages: [],
});
test("Back to an address with ?thread= opens that thread, as a direct load does", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target }) =>
      open ? createElement("div", { id: "page-comments" }, target?.id ?? "") : null,
  };
  globalThis.__openPage = async (id) => {
    const session = fakeSession(id, "one", "Thread fixture");
    const snapshot = session.snapshot;
    session.snapshot = () => ({ ...snapshot(), comments: [LINKED_THREAD] });
    return session;
  };
  const address = `/p/${ROADMAP}?thread=t1`;
  history.replaceState(null, "", address);
  await boot(signedIn, { ...catalog, read_page: { breadcrumbs: [] } });
  const panel = () => document.querySelector("#page-comments")?.textContent;
  assert.equal(await until(() => panel()), "t1", "a direct load opens the thread");
  assert.equal(location.search, "?thread=t1", "and keeps it in the address");
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  history.back();
  await until(() => location.search === "?thread=t1" || null);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  assert.equal(await until(() => panel()), "t1", "Back opens it again");
  assert.equal(location.search, "?thread=t1");
});
test("a Project link with ?thread= opens that thread on direct load, Back, and legacy canonicalization", async (t) => {
  cleanUp(t);
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target }) =>
      open ? createElement("div", { id: "page-comments" }, target?.id ?? "") : null,
  };
  globalThis.__openPage = async (id) => {
    const session = fakeSession(id, "one", "Project threads");
    const snapshot = session.snapshot;
    session.snapshot = () => ({ ...snapshot(), comments: [LINKED_THREAD] });
    return session;
  };
  const projectAnswers = {
    ...catalog,
    get_project: {
      project_id: PROJECT,
      document_id: ROADMAP,
      title: "Project threads",
      role: "owner",
    },
    read_page: { project_id: PROJECT, kind: "project", breadcrumbs: [] },
    list_pages: { principal: "one", pages: [], next_cursor: null },
  };
  const panel = () => document.querySelector("#page-comments")?.textContent;
  history.replaceState(null, "", `/project/${PROJECT}/Project-threads?thread=t1`);
  await boot(signedIn, projectAnswers);
  assert.equal(await until(() => panel()), "t1", "direct load opens Project thread");
  assert.equal(location.pathname, `/project/${PROJECT}/Project-threads`);
  assert.equal(location.search, "?doc=1&thread=t1");
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  history.back();
  await until(() => location.search === "?doc=1&thread=t1" || null);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  assert.equal(await until(() => panel()), "t1", "Back opens Project thread again");
  assert.equal(location.search, "?doc=1&thread=t1");
  // Legacy /p/<docId>?thread=t1 canonicalizes to /project/<prjId>/<slug>?doc=1&thread=t1.
  history.replaceState(null, "", `/p/${ROADMAP}?thread=t1`);
  await boot(signedIn, projectAnswers);
  assert.equal(await until(() => panel()), "t1", "legacy link opens Project thread");
  assert.equal(location.pathname, `/project/${PROJECT}/Project-threads`);
  assert.equal(location.search, "?doc=1&thread=t1");
});
test("a linked thread reveals its passage on a load, and not on a Back that restores a position", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  const targets = [];
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target }) => {
      if (open && target) targets.push(target);
      return open
        ? createElement("div", { id: "page-comments" }, `${target?.id}:${!!target?.reveal}`)
        : null;
    },
  };
  globalThis.__openPage = async (id) => {
    const session = fakeSession(id, "one", "Thread fixture");
    const snapshot = session.snapshot;
    session.snapshot = () => ({ ...snapshot(), comments: [LINKED_THREAD] });
    return session;
  };
  const address = `/p/${ROADMAP}?thread=t1`;
  history.replaceState(null, "", address);
  await boot(signedIn, { ...catalog, read_page: { breadcrumbs: [] } });
  const panel = () => document.querySelector("#page-comments")?.textContent;
  assert.equal(await until(() => panel()), "t1:true", "a direct load reveals the passage");
  await settle();
  // Re-renders keep the one request the editors reveal once.
  assert.equal(new Set(targets.map((target) => target.request)).size, 1);
  // The reader scrolled; the entry records it, as HeadingAnchors does.
  history.replaceState({ scroll: { path: `${location.pathname}${location.search}`, y: 40 } }, "");
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  history.back();
  await until(() => location.search === "?thread=t1" || null);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  assert.equal(await until(() => panel()), "t1:false", "Back restores, it doesn't reveal");
});
test("a thread asked for on a visit that never loaded its comments stays with that visit", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target }) =>
      open ? createElement("div", { id: "page-comments" }, target?.id ?? "") : null,
  };
  history.replaceState(null, "", "/");
  await boot(signedIn, { ...catalog, read_page: { breadcrumbs: [] } });
  await settle();
  // Following a row: the Page's open never finishes before Back.
  globalThis.__openPage = () => new Promise(() => {});
  history.pushState(null, "", `/p/${ROADMAP}?thread=t1`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  // A later plain visit to the same Page asked for no thread.
  globalThis.__openPage = async (id) => {
    const session = fakeSession(id, "one", "Thread fixture");
    const snapshot = session.snapshot;
    session.snapshot = () => ({ ...snapshot(), comments: [LINKED_THREAD] });
    return session;
  };
  history.pushState(null, "", `/p/${ROADMAP}`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await until(() => document.querySelector('[aria-label="Comments"]'));
  await settle();
  assert.equal(document.querySelector("#page-comments"), null, "no thread opened");
  assert.equal(location.search, "");
});
test("the Comments panel's read marks name the account of the Page's session", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ onRead }) => {
      useEffect(() => onRead?.({ thread_id: "t1", message_id: "m1" }), [onRead]);
      return null;
    },
  };
  globalThis.__openPage = async (id) => ({
    ...fakeSession(id, "one", "Mark fixture"),
    credentialCanWrite: true,
  });
  const marked = [];
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    mark_comment_inbox_read: (args) => (marked.push(args), { held: true }),
  });
  await until(() => marked.length > 0 || null, 3000);
  assert.deepEqual(marked[0], {
    page_id: ROADMAP,
    marks: [{ thread_id: "t1", message_id: "m1" }],
    expected_principal: "one",
  });
});
test("a fresh tab at a thread's address reads the unknown Inbox count for Next waiting thread", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target, next }) =>
      open && target
        ? createElement("div", { id: "page-comments" }, target.id, next?.({ id: target.id }))
        : null,
  };
  globalThis.__openPage = async (id) => {
    const session = fakeSession(id, "one", "Roadmap");
    const snapshot = session.snapshot;
    session.snapshot = () => ({ ...snapshot(), comments: [LINKED_THREAD] });
    // Read-only: no mark is sent whose answer would carry the count.
    return { ...session, credentialCanWrite: false };
  };
  const reads = [];
  history.replaceState(null, "", `/p/${ROADMAP}?thread=t1`);
  await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_comment_inbox: (args) => {
      reads.push(args);
      return {
        threads: [
          { page_id: ROADMAP, thread_id: "t1", title: "Roadmap" },
          { page_id: PLAN, thread_id: "t9", title: "Plan" },
        ],
        unread: { total: 2, shared: 0, waiting: 2, pages: {} },
        principal: "one",
      };
    },
  });
  const shown = await until(() =>
    document.querySelector('#page-comments button[aria-label^="Next waiting thread"]'),
  );
  assert.equal(shown?.getAttribute("aria-label"), "Next waiting thread, 2 waiting");
  assert.deepEqual(
    reads.map((args) => args.limit),
    [1, 10],
    "the count once, then the list",
  );
});
test("Next waiting thread shows while the Inbox counts threads, and opens the next one's Page", async (t) => {
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });
  globalThis.__editor = {
    ...editorSurface,
    PageControls: ({ children }) => children,
    CommentsPanel: ({ open, target, next }) =>
      open && target
        ? createElement("div", { id: "page-comments" }, target.id, next?.({ id: target.id }))
        : null,
  };
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    const session = fakeSession(id, "one", id === PLAN ? "Plan" : "Roadmap");
    const snapshot = session.snapshot;
    const thread = id === PLAN ? "t9" : "t1";
    session.snapshot = () => ({ ...snapshot(), comments: [{ ...LINKED_THREAD, id: thread }] });
    // A read-only credential: it sends no marks, so the threads stay unread.
    return { ...session, credentialCanWrite: false };
  };
  const reads = [];
  const rows = [
    { page_id: ROADMAP, thread_id: "t1", title: "Roadmap" },
    { page_id: PLAN, thread_id: "t9", title: "Plan" },
  ];
  history.replaceState(null, "", "/");
  await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_comment_inbox: (args) => {
      reads.push(args);
      return {
        threads: args.limit === 1 ? rows.slice(0, 1) : rows,
        unread: { total: 2, shared: 0, waiting: 2, pages: {} },
        principal: "one",
      };
    },
  });
  await until(() => document.querySelector(".library-inbox-count") || null);
  // Following an Inbox row: the Page opens with its thread.
  history.pushState(null, "", `/p/${ROADMAP}?thread=t1`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  const control = () =>
    document.querySelector('#page-comments button[aria-label^="Next waiting thread"]');
  const shown = await until(control);
  assert.equal(shown?.getAttribute("aria-label"), "Next waiting thread, 2 waiting");
  assert.deepEqual(reads.at(-1), { view: "waiting", limit: 10 });
  await act(() => shown.click());
  await until(() => opened.includes(PLAN) || null);
  assert.equal(readPageRoute(location.href).pageId, PLAN);
  assert.equal(location.search, "?thread=t9");
  assert.equal(
    await until(() => document.querySelector("#page-comments")?.firstChild?.textContent),
    "t9",
  );
  // On Plan, the Roadmap thread waits too, and the control offers it once.
  const back = await until(control);
  await act(() => back.click());
  await until(() => readPageRoute(location.href).pageId === ROADMAP || null);
  assert.equal(location.search, "?thread=t1");
  await settle();
  // Both threads were visited through the control: it doesn't come back.
  assert.equal(control(), null, "a read-only credential doesn't go round in a loop");
});
const pageAction = (label) =>
  [...document.querySelectorAll(".fake-page-actions button")].find(
    (button) => button.textContent === label,
  );
const openRow = async (title) => {
  await click(pageLinks().find((link) => linkTitle(link) === title));
  await settle();
};
/** Open `pageId`'s address and leave the library behind; the open never ends. */
const leaveForPage = async (pageId) => {
  globalThis.__openPage = () => new Promise(() => {});
  history.pushState(null, "", `/p/${pageId}`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(markup(".library-view"), null, "the library left the screen");
};
const closed = () => {
  const gate = {};
  gate.promise = new Promise((resolve) => (gate.release = resolve));
  return gate;
};
const sessionRequests = (app) => app.requests.filter((path) => path === "/api/auth/session").length;
/** The library's own button named `name` (the picker has a New Page too). */
const button = (name) =>
  [...document.querySelectorAll(".library-view button")].find(
    (element) => element.textContent.trim() === name,
  );
const toolCalls = (app, name) => app.requests.filter((entry) => entry === name).length;
/** Wait at most `ms` for `found()` to return something, then return it, so a
 * missing element fails its assertion rather than hanging the file. */
async function until(found, ms = 2000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const value = found();
    if (value) return value;
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  return found();
}
const cleanUp = (t) =>
  t.after(() => {
    delete globalThis.__openPage;
    delete globalThis.__editor;
    history.replaceState(null, "", "/");
  });

test("a Page's sources and the Pages it holds share one row under the title after updates", async (t) => {
  cleanUp(t);
  globalThis.__editor = {
    ...editorSurface,
    SubPages: () => createElement("nav", { "aria-label": "Sub-pages" }),
    SourcesLine: () => createElement("div", { "aria-label": "Sources" }),
  };
  const session = fakeSession(ROADMAP, "one", "Roadmap");
  globalThis.__openPage = async () => session;
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, { ...catalog, read_page: { kind: "page", breadcrumbs: [] } });
  const menu = await until(() => document.querySelector('nav[aria-label="Sub-pages"]'));
  assert.ok(menu);
  await act(() => session.rename("Roadmap v2"));
  assert.equal(document.querySelectorAll('article [aria-label="Sources"]').length, 1);
  const facts = menu.parentElement;
  assert.equal(facts.className, "page-facts");
  assert.ok(facts.previousElementSibling.matches(".document-title"));
  // Sources first, then the Pages line.
  assert.deepEqual(
    [...facts.children].map((element) => element.getAttribute("aria-label")),
    ["Sources", "Sub-pages"],
  );
});

test("Project and content Page links open the existing document editor and tree", async (t) => {
  cleanUp(t);
  const opened = [];
  globalThis.__editor = editorSurface;
  const copied = [];
  const previousClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => copied.push(value) },
  });
  t.after(() =>
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: previousClipboard }),
  );
  globalThis.__openPage = async (id) => {
    opened.push(id);
    return fakeSession(id, "one", "Existing project content");
  };
  for (const prefix of ["project", "p"]) {
    history.replaceState(null, "", prefix === "p" ? `/p/${ROADMAP}` : `/project/${PROJECT}?doc=1`);
    const app = await boot(signedIn, {
      ...catalog,
      get_project: { project_id: PROJECT, document_id: ROADMAP, title: "Launch", role: "owner" },
      read_page: { project_id: PROJECT, kind: "project", breadcrumbs: [] },
      list_pages: {
        principal: "one",
        pages: [{ page_id: PLAN, project_id: PROJECT, parent_id: null, title: "Plan" }],
        next_cursor: null,
      },
    });
    await until(() => document.querySelector(".project-pages a"));
    assert.equal(opened.at(-1), ROADMAP);
    assert.equal(location.pathname, `/project/${PROJECT}/Existing-project-content`);
    assert.equal(
      document.querySelector(".document-print-title")?.textContent,
      "Existing project content",
    );
    assert.match(document.querySelector(".project-pages")?.textContent, /Plan/);
    assert.equal(document.querySelector(".project-view"), null);
    assert.equal(document.querySelectorAll(".project-pages a").length, 1);
    assert.equal(toolCalls(app, "get_project"), 1, "resolved Project details are reused");
    assert.equal(
      document.querySelector(".project-eyebrow a")?.getAttribute("href"),
      `/project/${PROJECT}`,
      "the Project eyebrow leads to the Project's listing",
    );
    const count = opened.length;
    history.pushState(null, "", `/p/${ROADMAP}`);
    await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
    assert.equal(
      location.pathname,
      `/project/${PROJECT}/Existing-project-content`,
      "same-document navigation canonicalizes too",
    );
    assert.equal(opened.length, count, "canonicalization never reopens the content document");
    await click(pageAction("Copy link"));
    assert.equal(location.search, "?doc=1", "the open document's address says so");
    assert.equal(copied.at(-1), `http://localhost/project/${PROJECT}/Existing-project-content`);
    assert.equal(!!pageAction("Move to Trash"), false);
  }
});

test("the document menu's Copy link carries the title's slug, else the address's", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const copied = [];
  const previousClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => copied.push(value) },
  });
  t.after(() =>
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: previousClipboard }),
  );
  // The copy never waits for the address to catch up with the title. Each
  // case opens its own Page so each address starts clean.
  for (const [n, path, title, expected, search = ""] of [
    [1, "", "Plan content", "/Plan-content"],
    [2, "/Some-Title", "Plan content", "/Plan-content"],
    // A title with no slug keeps the one the address shows, or none.
    [3, "/Some-Title/", "日本語", "/Some-Title"],
    [4, "", "", ""],
    // The thread an address shows stays in it and stays out of the copy.
    [5, "/Some-Title", "Plan content", "/Plan-content", "?thread=t1"],
  ]) {
    const id = `3c160b47-6df1-4983-81eb-00000000000${n}`;
    const address = `/p/${id}${path}${search}`;
    globalThis.__openPage = async (opened) => fakeSession(opened, "one", title);
    history.replaceState(null, "", address);
    await boot(signedIn, {
      ...catalog,
      read_page: ({ page_id }) => ({ page_id, kind: "page", breadcrumbs: [] }),
    });
    // This boot's Page, not the one before it, is on screen.
    await until(
      () => document.querySelector('input[aria-label="Page title"]')?.value === title || null,
    );
    const before = copied.length;
    await click(await until(() => pageAction("Copy link")));
    await until(() => copied.length > before);
    assert.equal(copied.length, before + 1, address);
    assert.equal(
      copied.at(-1),
      `http://localhost/p/${id}${expected}`,
      `${address} titled ${JSON.stringify(title)}`,
    );
    assert.equal(shownPagePath(), `/p/${id}`, address);
    await until(() => location.pathname === `/p/${id}${expected}` || null);
    assert.equal(location.search, search, address);
  }
});

test("signed-out Project links name the Project and failed opens offer a way back", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(() => Response.json({ error: "Sign in required" }, { status: 401 }));
  assert.equal(document.querySelector("h1").textContent, "Sign in to open this Project.");
  await boot(signedIn, {
    ...catalog,
    get_project: () => Response.json({ error: "Unavailable" }, { status: 404 }),
  });
  const back = await until(() =>
    [...document.querySelectorAll("main a")].find((link) => link.textContent === "Home"),
  );
  assert.equal(back?.getAttribute("href"), "/");
});

test("a refused Project shows this session's organizations and links back through sign-in", async (t) => {
  cleanUp(t);
  const address = "/project/" + PROJECT + "?thread=t1#section\\one";
  history.replaceState(null, "", address);
  await boot(
    () =>
      Response.json({
        identity: { principal: "one", displayName: "Kyle" },
        accountControls: true,
        accountMenu: { organizations: ["Kilo", "Example Labs"] },
      }),
    {
      ...catalog,
      get_project: () =>
        Response.json({ error: "Unavailable", code: "project_not_found" }, { status: 404 }),
    },
  );
  const screen = await until(() => document.querySelector(".no-access"));
  assert.match(screen.textContent, /Kyle \(Kilo, Example Labs\)/);
  const login = new URL(screen.querySelector('a[href^="/api/auth/login"]').href);
  assert.equal(
    safeReturnTo(login.searchParams.get("return_to"), location.origin),
    address.replace("?", "?doc=1&").replaceAll("\\", "%5C"),
  );
});

test("leaving a resolving Project cannot install its late document", async (t) => {
  cleanUp(t);
  const gate = closed();
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    return fakeSession(id, "one", "Direct Page");
  };
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(signedIn, { ...catalog, get_project: () => gate.promise, read_page: {} });
  history.pushState(null, "", `/p/${PLAN}`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  gate.release({ document_id: ROADMAP });
  await settle();
  assert.deepEqual(opened, [PLAN]);
  assert.equal(shownPagePath(), `/p/${PLAN}`);
});

test("Project navigation detaches the previous Page while its checkpoint drains, then retries a failed lookup", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const previous = fakeSession(PLAN, "one", "Previous local content", { draft: true });
  const draining = closed();
  let leaves = 0;
  previous.leave = () => {
    leaves++;
    return draining.promise;
  };
  previous.closeSettled = () => draining.promise;
  t.after(() => draining.release());
  globalThis.__openPage = async (id) =>
    id === PLAN ? previous : fakeSession(id, "one", "Destination content");
  const lookup = deferredAnswer();
  let fail = true;
  history.replaceState(null, "", `/p/${PLAN}`);
  await boot(signedIn, {
    ...catalog,
    read_page: ({ page_id }) => ({
      page_id,
      kind: page_id === ROADMAP ? "project" : "page",
      ...(page_id === ROADMAP && { project_id: PROJECT }),
      breadcrumbs: [],
    }),
    get_project: () =>
      fail ? lookup.promise : { project_id: PROJECT, document_id: ROADMAP, role: "owner" },
  });
  assert.ok(await until(() => pageAction("Copy link")));
  history.pushState(null, "", `/project/${PROJECT}?doc=1`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(leaves, 1, "the host drains the previous Page without awaiting it");
  assert.equal(document.querySelector(".document-print-title"), null);
  assert.equal(pageAction("Copy link"), undefined);
  assert.equal(document.querySelector('[role="status"]')?.textContent, "Opening…");
  await act(() => lookup.resolve(Response.json({ error: "Lookup failed" }, { status: 503 })));
  await settle();
  assert.equal(document.querySelector(".document-print-title"), null);
  const retry = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === "Retry opening Project",
  );
  assert.ok(retry);
  fail = false;
  await click(retry);
  assert.equal(
    (await until(() => document.querySelector(".document-print-title")))?.textContent,
    "Destination content",
  );
  assert.equal(leaves, 1, "retrying never closes the draining Page twice");
  assert.equal(pageAction("Move to Trash"), undefined);
});

test("a content document's failed Project lookup offers retry and ignores its late answer after navigation", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) =>
    fakeSession(id, "one", id === ROADMAP ? "Project content" : "Other");
  const answer = deferredAnswer();
  let attempts = 0;
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const app = await boot(signedIn, {
    ...catalog,
    read_page: ({ page_id }) => ({
      page_id,
      kind: page_id === ROADMAP ? "project" : "page",
      ...(page_id === ROADMAP && { project_id: PROJECT }),
      breadcrumbs: [],
    }),
    get_project: () =>
      ++attempts === 1
        ? Response.json({ error: "Lookup failed" }, { status: 503 })
        : answer.promise,
  });
  assert.ok(await until(() => pageAction("Retry Project access")));
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Project content");
  assert.equal(
    location.pathname,
    `/project/${PROJECT}/Project-content`,
    "disclosed content canonicalizes its legacy link",
  );
  assert.ok(app.banners().length);
  await click(pageAction("Retry Project access"));
  await settle();
  assert.equal(attempts, 2);
  assert.equal(pageAction("Retry Project access"), undefined, "no duplicate retry while loading");
  history.pushState(null, "", `/p/${PLAN}`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  await act(() => answer.resolve({ project_id: PROJECT, role: "owner", document_id: ROADMAP }));
  await settle();
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Other");
  assert.equal(pageAction("Retry Project access"), undefined);
});

test("retrying Project access updates only the installed content document's sharing context", async (t) => {
  cleanUp(t);
  let sharing;
  globalThis.__editor = {
    ...editorSurface,
    PageControls: (props) => {
      sharing = props.project;
      return editorSurface.PageControls(props);
    },
  };
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Project content");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  let fail = true;
  const app = await boot(signedIn, {
    ...catalog,
    read_page: { page_id: ROADMAP, kind: "project", project_id: PROJECT, breadcrumbs: [] },
    get_project: () =>
      fail
        ? Response.json({ error: "Lookup failed" }, { status: 503 })
        : { project_id: PROJECT, document_id: ROADMAP, role: "owner" },
  });
  assert.ok(await until(() => pageAction("Retry Project access")));
  assert.deepEqual(sharing, { project_id: PROJECT, role: "unavailable" });
  fail = false;
  await click(pageAction("Retry Project access"));
  await until(() => sharing.role === "owner");
  assert.equal(sharing.project_id, PROJECT);
  assert.equal(sharing.role, "owner");
  assert.equal(pageAction("Retry Project access"), undefined);
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Project content");
});

test("a directly granted content document opens without exposing Project access", async (t) => {
  cleanUp(t);
  let sharing;
  globalThis.__editor = {
    ...editorSurface,
    PageControls: (props) => {
      sharing = props.project;
      return editorSurface.PageControls(props);
    },
  };
  globalThis.__openPage = async (id) => ({
    ...fakeSession(id, "one", "Shared document"),
    canDelete: false,
  });
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const app = await boot(signedIn, { ...catalog, read_page: { kind: "page", breadcrumbs: [] } });
  await until(() => document.querySelector(".document-print-title"));
  assert.equal(toolCalls(app, "get_project"), 0);
  assert.equal(shownPagePath(), `/p/${ROADMAP}`);
  assert.equal(document.querySelector(".project-pages"), null);
  assert.equal(document.querySelector(".project-eyebrow"), null);
  assert.equal(sharing, null, "direct access never opens Project membership controls");
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Shared document");
});

test("a late document location cannot disclose a Project after an account change", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const who = { current: "alice" };
  globalThis.__openPage = async (id) => fakeSession(id, "alice", "Content");
  const placed = deferredAnswer();
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const projectListings = [];
  const app = await boot(accountSession(who), {
    ...catalog,
    read_page: () => placed.promise,
    list_pages: (args) => {
      if (args.project_id) projectListings.push(args);
      return catalog.list_pages;
    },
  });
  assert.ok(await until(() => pageAction("Copy link")));
  who.current = "bob";
  await sessionCheck();
  await act(() =>
    placed.resolve({
      kind: "project",
      project_id: PROJECT,
      breadcrumbs: [{ kind: "project", project_id: PROJECT, title: "Private Project" }],
    }),
  );
  await settle();
  assert.equal(shownPagePath(), `/p/${ROADMAP}`, "late metadata cannot rewrite the URL");
  assert.equal(toolCalls(app, "get_project"), 0);
  assert.equal(projectListings.length, 0, "the stale Project tree is never requested");
  assert.equal(document.querySelector(".project-eyebrow"), null);
  assert.doesNotMatch(document.body.textContent, /Private Project/);
});

test("a Project's Pages line gives way to the rail and returns when the rail hides", async (t) => {
  cleanUp(t);
  // A window wide enough for the rail; not a phone.
  const narrow = globalThis.matchMedia;
  globalThis.matchMedia = (query) => ({
    matches: /min-width/.test(query),
    addEventListener() {},
    removeEventListener() {},
  });
  t.after(() => {
    globalThis.matchMedia = narrow;
    localStorage.removeItem("nteract.pages.rail");
  });
  // The rail's own button, without its stylesheet.
  const PageRail = ({ state, dispatch }) =>
    createElement(
      "div",
      null,
      createElement(
        "button",
        {
          type: "button",
          className: "page-rail-toggle",
          "data-level": state.level,
          onClick: () => dispatch({ type: "toggle" }),
        },
        "rail",
      ),
      createElement(
        "button",
        { type: "button", className: "fake-rail-back", onClick: () => dispatch({ type: "back" }) },
        "back",
      ),
    );
  globalThis.__editor = { ...editorSurface, PageRail };
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Content");
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(signedIn, {
    ...catalog,
    get_project: { project_id: PROJECT, document_id: ROADMAP, title: "Launch", role: "owner" },
    read_page: { project_id: PROJECT, kind: "project", breadcrumbs: [] },
    list_pages: {
      principal: "one",
      pages: [{ page_id: PLAN, project_id: PROJECT, parent_id: null, title: "Plan" }],
      next_cursor: null,
    },
  });
  const toggle = await until(() => document.querySelector(".page-rail-toggle"));
  assert.ok(toggle, "the rail is offered on a Project");
  await settle();
  assert.equal(document.querySelector(".project-pages"), null, "the rail holds the Pages");
  // Hidden: the line is the way to the Pages again, and focus stays put.
  toggle.focus();
  await click(toggle);
  assert.ok(await until(() => document.querySelector(".project-pages a")), "the line returns");
  assert.equal(localStorage.getItem("nteract.pages.rail"), "hidden");
  assert.equal(document.activeElement, document.querySelector(".page-rail-toggle"));
  // Shown from inside the line: the line goes and focus moves to the rail.
  document.querySelector(".project-pages a").focus();
  await click(document.querySelector(".page-rail-toggle"));
  await settle();
  assert.equal(document.querySelector(".project-pages"), null);
  assert.equal(document.activeElement, document.querySelector(".page-rail-toggle"));
  assert.notEqual(document.activeElement, document.body);
  // Zoomed out to the Project list, the rail no longer holds the Pages.
  await click(document.querySelector(".fake-rail-back"));
  assert.ok(await until(() => document.querySelector(".project-pages a")), "the line returns");
  assert.equal(document.querySelector(".page-rail-toggle").dataset.level, "projects");
});

test("late Project tree rows never paint over the next document", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Content");
  const listed = deferredAnswer();
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(signedIn, {
    ...catalog,
    get_project: { project_id: PROJECT, document_id: ROADMAP, role: "owner" },
    read_page: ({ page_id }) => ({
      kind: page_id === ROADMAP ? "project" : "page",
      ...(page_id === ROADMAP && { project_id: PROJECT }),
      breadcrumbs: [],
    }),
    list_pages: () => listed.promise,
  });
  assert.ok(await until(() => document.querySelector(".project-pages")));
  history.pushState(null, "", `/p/${PLAN}`);
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  await act(() =>
    listed.resolve({
      pages: [{ page_id: ROADMAP, project_id: PROJECT, title: "Stale child", parent_id: null }],
    }),
  );
  await settle();
  assert.equal(shownPagePath(), `/p/${PLAN}`);
  assert.equal(document.querySelector(".project-pages"), null);
  assert.doesNotMatch(document.body.textContent, /Stale child/);
});

test("a Project member sees shared tree rows but no structure controls", async (t) => {
  cleanUp(t);
  globalThis.__openPage = async (id) => ({
    ...fakeSession(id, "one", "Shared Project"),
    canDelete: false,
  });
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(signedIn, {
    ...catalog,
    get_project: { project_id: PROJECT, role: "viewer", document_id: ROADMAP },
    read_page: { project_id: PROJECT, kind: "project", breadcrumbs: [] },
    list_pages: {
      principal: "one",
      pages: [{ page_id: PLAN, project_id: PROJECT, shared: true, title: "Member child" }],
      next_cursor: null,
    },
  });
  await until(() => document.querySelector(".project-pages a"));
  assert.match(document.querySelector(".project-pages").textContent, /Member child/);
  await click(document.querySelector(".project-pages .sub-pages-trigger"));
  assert.equal(document.querySelector(".sub-pages-create"), null);
});

test("a Project tree keeps its rows when a return goes unanswered and drops them for another account", async (t) => {
  cleanUp(t);
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Launch");
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  const server = { answer: "rows" };
  const app = await boot(signedIn, {
    ...catalog,
    get_project: { project_id: PROJECT, role: "owner", document_id: ROADMAP },
    read_page: { project_id: PROJECT, kind: "project", breadcrumbs: [] },
    list_pages: () => {
      if (server.answer === "offline") throw new TypeError("Failed to fetch");
      return {
        principal: server.answer === "bob" ? "bob" : "one",
        pages: [{ page_id: PLAN, project_id: PROJECT, parent_id: null, title: "Plan" }],
        next_cursor: null,
      };
    },
  });
  await until(() => document.querySelector(".project-pages a"));
  const treeReads = () => app.requests.filter((name) => name === "list_pages").length;
  const comeBack = async () => {
    await act(() => window.dispatchEvent(new window.Event("blur")));
    await act(() => window.dispatchEvent(new window.Event("focus")));
    await settle();
  };
  server.answer = "offline";
  const before = treeReads();
  await comeBack();
  assert.equal(treeReads(), before + 1, "the return asks for the tree again");
  assert.match(document.querySelector(".project-pages")?.textContent ?? "", /Plan/);
  server.answer = "bob";
  await comeBack();
  assert.equal(treeReads(), before + 2);
  assert.equal(
    document.querySelector(".project-pages a"),
    null,
    "another account's answer clears it",
  );
});

test("an account change forgets the rows remembered for the last one", async (t) => {
  cleanUp(t);
  const who = { current: "alice" };
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  await boot(accountSession(who), gatedCatalog(gate, { who }));
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
  // Bob signs in from another window, then Alice again.
  who.current = "bob";
  await sessionCheck();
  who.current = "alice";
  Object.assign(gate, closed());
  await sessionCheck();
  assert.deepEqual(rows(), [], "nothing Alice saw before Bob paints");
  assert.match(document.querySelector(".index-status[role=status]")?.textContent ?? "", /Loading/);
  gate.release();
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
});

test("sign-out forgets the rows remembered for the account", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  await boot(signedIn, gatedCatalog(gate), {
    paths: { "/api/auth/logout": () => Response.json({ ok: true }) },
  });
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
  await click(
    [...document.querySelectorAll(".account-actions button")].find((button) =>
      button.textContent.includes("Sign out"),
    ),
  );
  await settle();
  // jsdom keeps this tab after sign-out; what it shows next must not
  // come from memory.
  await leaveForPage(PLAN);
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.deepEqual(rows(), [], "nothing paints from before the sign-out");
  gate.release();
  await settle();
});

const withAccountControls = () =>
  Response.json({
    identity: { principal: "one", displayName: "Kyle" },
    canWrite: true,
    accountControls: true,
  });
const accountMenuItems = () =>
  [
    ...document.querySelectorAll(
      ".account-actions .menu-popover > button, .account-actions .menu-popover > a",
    ),
  ].map((node) => node.textContent.trim());

test("the account menu shows memberships and keeps a personal email in the name's hover title", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  let accountMenu = {
    organizations: ["Anaconda", "Example Labs"],
    links: [
      { label: "Account settings", href: "https://account.example/settings" },
      { label: "Unsafe", href: "javascript:alert(1)" },
      { label: "Profile", href: "https://account.example/profile" },
    ],
    picture: "https://auth.example/p.jpg",
  };
  let identity = { principal: "work", displayName: "Example Person" };
  await boot(() => Response.json({ identity, accountMenu, canWrite: true }), {
    list_pages: () => ({ pages: [], principal: identity.principal }),
    list_projects: () => ({ projects: [], principal: identity.principal }),
  });
  await settle();
  const name = () => document.querySelector(".account-name");
  assert.equal(
    name().querySelector(".account-organizations").textContent,
    "Anaconda, Example Labs",
  );
  assert.equal(name().hasAttribute("title"), false);

  const summary = document.querySelector(".account-actions summary");
  const links = () => [...document.querySelectorAll('.account-actions a:not([href="/connect"])')];
  assert.deepEqual(
    links().map((link) => link.href),
    ["https://account.example/settings", "https://account.example/profile"],
  );
  assert.match(links()[0].textContent, /Account settings/);
  assert.equal(links()[0].target, "_blank");
  assert.equal(links()[0].rel, "noopener noreferrer");
  const img = summary.querySelector("img");
  assert.equal(img.src, accountMenu.picture);
  assert.equal(img.className, "account-avatar");
  assert.equal(img.getAttribute("referrerpolicy"), "no-referrer");
  await act(async () => img.dispatchEvent(new window.Event("error")));
  assert.ok(summary.querySelector("svg"));
  identity = { principal: "personal", displayName: "Example Person" };
  accountMenu = { email: "person@example.test" };
  await sessionCheck();
  assert.equal(name().textContent, "Example Person");
  assert.equal(name().title, accountMenu.email);
  assert.equal(links().length, 0);
  assert.equal(document.querySelector(".account-actions summary").title, "Account");

  identity.displayName = accountMenu.email;
  accountMenu = undefined;
  await sessionCheck();
  assert.equal(name().textContent, "Your account");
  assert.equal(name().hasAttribute("title"), false);
});

test("a host that doesn't advertise account controls offers no Connected agents", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  const app = await boot(signedIn, catalog);
  await settle();
  assert.equal(
    accountMenuItems().some((text) => text.includes("Connected agents")),
    false,
  );
  assert.ok(accountMenuItems().some((text) => text.includes("Sign out")));
  assert.equal(app.requests.includes("/api/auth/grants"), false);
});

test("a 404 from the account routes hides Connected agents without an error", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  // What an ingress without the account routes answers: a proxy's HTML 404.
  const app = await boot(withAccountControls, catalog, {
    paths: {
      "/api/auth/grants": () =>
        new Response("<h1>Not Found</h1>", {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
    },
  });
  await settle();
  const entry = () =>
    [...document.querySelectorAll(".account-actions button")].find((button) =>
      button.textContent.includes("Connected agents"),
    );
  await click(entry());
  await settle();
  const dialog = document.querySelector(".connected-agents-dialog");
  assert.match(dialog.textContent, /aren't available on this server yet/);
  assert.equal(dialog.querySelector("[role=alert]"), null);
  assert.equal(
    [...dialog.querySelectorAll("button")].some((b) =>
      b.textContent.includes("Sign out everywhere"),
    ),
    false,
  );
  assert.deepEqual(app.banners(), []);
  await click(dialog.querySelector('[aria-label="Close Connected agents"]'));
  await settle();
  assert.equal(document.querySelector(".connected-agents-dialog"), null);
  assert.equal(entry(), undefined, "the menu stops offering it");
  assert.equal(app.requests.includes("/api/auth/logout-all"), false);
});

test("the account menu lists connected agents, disconnects one and signs out everywhere", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  const handle = (n) => String(n).repeat(43);
  const agents = [
    {
      id: handle(1),
      name: "Kilo",
      reconnect_recommended: true,
      scope: "pages:read pages:write",
      created_at: "2026-11-01T12:00:00.000Z",
      expires_at: "2026-12-01T12:00:00.000Z",
    },
    {
      id: handle(2),
      name: "ChatGPT",
      scope: "pages:read",
      created_at: null,
      expires_at: "2026-12-01T12:00:00.000Z",
    },
  ];
  const gate = {};
  const app = await boot(withAccountControls, gatedCatalog(gate), {
    paths: {
      "/api/auth/grants": () => Response.json({ agents }),
      [`/api/auth/grants/${handle(1)}/revoke`]: () => Response.json({ revoked: true }),
      "/api/auth/logout-all": () => Response.json({ ok: true, sessions: 2, agents: 1 }),
    },
  });
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
  const menuButton = (text) =>
    [...document.querySelectorAll(".account-actions button")].find((button) =>
      button.textContent.includes(text),
    );
  const dialogButton = (text) =>
    [...document.querySelectorAll(".connected-agents-dialog button")].find((button) =>
      button.textContent.includes(text),
    );
  const listed = () =>
    [...document.querySelectorAll(".connected-agents li strong")].map((node) => node.textContent);
  await click(menuButton("Connected agents"));
  await settle();
  assert.deepEqual(listed(), ["Kilo", "ChatGPT"]);
  const migration = document.querySelector('.connected-agents-dialog a[href="/connect"]');
  assert.equal(migration?.textContent, "reconnect through the new sign-in");
  // The list and the sign-out action cover grants approved through Pages.
  const copy = document.querySelector(".connected-agents-dialog").textContent;
  assert.match(copy, /permissions you approved through Pages sign-in/);
  assert.match(copy, /disconnect every agent connected through Pages sign-in/);
  assert.match(
    document.querySelector(".connected-agents").textContent,
    /Read and edit.*Connected earlier · Read only/,
  );
  await click(document.querySelector(`[aria-label="Disconnect Kilo"]`));
  await settle();
  assert.deepEqual(listed(), ["ChatGPT"]);
  assert.equal(document.querySelector('.connected-agents-dialog a[href="/connect"]'), null);
  assert.ok(app.requests.includes(`/api/auth/grants/${handle(1)}/revoke`));

  // Sign out everywhere asks first, and Cancel goes back.
  await click(dialogButton("Sign out everywhere"));
  assert.ok(dialogButton("Cancel"));
  assert.equal(app.requests.includes("/api/auth/logout-all"), false);
  await click(dialogButton("Cancel"));
  assert.equal(dialogButton("Cancel"), undefined);
  await click(dialogButton("Sign out everywhere"));
  await click(dialogButton("Sign out everywhere"));
  await settle();
  assert.equal(app.requests.filter((path) => path === "/api/auth/logout-all").length, 1);
  // Like Sign out, nothing remembered for the account paints afterwards.
  await leaveForPage(PLAN);
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.deepEqual(rows(), [], "nothing paints from before the sign-out");
  gate.release();
  await settle();
});

test("a tool call refused as signed out forgets the rows, checks the session and asks for the Projects again", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  const app = await boot(signedIn, gatedCatalog(gate));
  await settle();
  await leaveForPage(PLAN);
  const checks = sessionRequests(app);
  const projects = toolCalls(app, "list_projects");
  gate.refuse = true;
  history.back();
  await settle();
  assert.equal(sessionRequests(app), checks + 1, "the session is asked again");
  // Back asks for the Projects once; the same account answering the session
  // check asks again, since the 401 forgot them.
  assert.equal(toolCalls(app, "list_projects"), projects + 2);
  assert.ok(document.querySelector(".library-view"));
  gate.refuse = false;
  await leaveForPage(PLAN);
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.deepEqual(rows(), [], "nothing paints from before the 401");
  gate.release();
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
});

test("the page menu puts each action in its section and has no Save recovery copy", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const session = Object.assign(fakeSession(ROADMAP, "one", "Roadmap"), {
    canWrite: true,
    // A refused sync is when the notice offers Save recovery copy. The menu
    // still has no such entry.
    refusalEvidence: { code: "schema_refused", correlated: true },
    recoveryCapture: { state: { name: "idle" } },
  });
  globalThis.__openPage = async () => session;
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, {
    ...catalog,
    read_page: ({ page_id }) => ({ page_id, kind: "page", breadcrumbs: [] }),
  });
  await until(() => pageAction("Move to Trash"));
  const groups = [...document.querySelectorAll(".fake-page-actions button")].map((button) => [
    button.textContent,
    button.dataset.group,
  ]);
  assert.deepEqual(groups, [
    ["Show formatting", "view"],
    ["Copy link", "copy"],
    ["Sources", "page"],
    ["Move to…", "page"],
    ["Move to Trash", "danger"],
  ]);
  assert.equal(
    groups.some(([label]) => /recovery copy/i.test(label)),
    false,
  );
});

test("Project content documents offer neither Move nor Trash", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.confirm = () => true;
  t.after(() => delete globalThis.confirm);
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  const placed = deferredAnswer();
  const tools = {
    ...gatedCatalog(gate, { pages: ROADMAP_AND_PLAN }),
    read_page: () => placed.promise,
    delete_page: () => ({ page_id: PLAN }),
  };
  await boot(signedIn, tools);
  await settle();
  assert.deepEqual(rows(), ["Roadmap", "Plan"]);
  globalThis.__openPage = (id) => Promise.resolve(fakeSession(id, "one", "Plan"));
  await openRow("Plan");
  assert.equal(shownPagePath(), `/p/${PLAN}`);
  assert.ok(await until(() => pageAction("Copy link")), "the Page is open");
  assert.equal(!!pageAction("Move to Trash"), false, "unknown placement cannot be trashed");
  assert.ok(pageAction("Move to…"), "offered before read_page answers; it asks when chosen");
  placed.resolve({ page_id: PLAN, project_id: PROJECT, kind: "project", breadcrumbs: [] });
  await settle();
  assert.equal(!!pageAction("Move to…"), false, "Project content stays put");
  assert.equal(!!pageAction("Move to Trash"), false);
});

test("an owned Project offers Delete Project… in its document menu, previews, and navigates home on confirm", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const calls = [];
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Launch");
  await boot(signedIn, {
    ...catalog,
    get_project: () => ({
      project_id: PROJECT,
      document_id: PLAN,
      title: "Launch",
      role: "owner",
      revision: 1,
    }),
    read_page: () => ({ page_id: PLAN, project_id: PROJECT, kind: "project", breadcrumbs: [] }),
    delete_project: (args) => {
      calls.push(args);
      if (args.action === "preview") {
        return {
          project_id: PROJECT,
          title: "Launch",
          preview_token: "pp1.launch",
          collaborators: [],
          pending_invitations: 0,
          comment_count: 0,
        };
      }
      return { project_id: PROJECT, deleted: true };
    },
  });
  const deleteAction = await until(() => pageAction("Delete Project…"));
  assert.ok(deleteAction, "Project owner sees Delete Project… in document menu");
  assert.equal(!!pageAction("Move to Trash"), false);
  await click(deleteAction);
  const confirmButton = await until(() =>
    [...document.querySelectorAll(".delete-project-dialog button")].find((b) =>
      b.textContent.includes("Delete permanently"),
    ),
  );
  assert.ok(confirmButton, "preview loaded confirmation dialog");
  await click(confirmButton);
  await until(() => location.pathname === "/");
  assert.ok(
    await until(() => document.querySelector(".page-library")),
    "returns cleanly to the home Library after Project deletion",
  );
  assert.doesNotMatch(document.body.textContent, /Retry opening Project/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, "preview");
  assert.equal(calls[1].action, "confirm");
  assert.equal(calls[1].preview_token, "pp1.launch");
});

test("Delete Project… is hidden for Project members and ordinary Pages inside an owned Project", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Shared");
  await boot(signedIn, {
    ...catalog,
    get_project: () => ({
      project_id: PROJECT,
      document_id: PLAN,
      title: "Shared",
      role: "editor",
      revision: 1,
    }),
    read_page: () => ({ page_id: PLAN, project_id: PROJECT, kind: "project", breadcrumbs: [] }),
  });
  assert.ok(await until(() => pageAction("Copy link")));
  assert.equal(!!pageAction("Delete Project…"), false, "Project editor cannot delete Project");

  // Ordinary Page inside an owned Project offers Move to Trash, not Delete Project….
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", `/p/${ROADMAP}`);
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  await boot(signedIn, {
    ...catalog,
    list_projects: () => ({
      projects: [{ project_id: PROJECT, document_id: PLAN, title: "Launch", role: "owner" }],
    }),
    read_page: () => ({
      page_id: ROADMAP,
      project_id: PROJECT,
      kind: "page",
      breadcrumbs: [{ kind: "project", project_id: PROJECT, title: "Launch" }],
    }),
  });
  assert.ok(await until(() => pageAction("Move to Trash")));
  assert.equal(
    !!pageAction("Delete Project…"),
    false,
    "ordinary Page inside owned Project must not offer Delete Project…",
  );
});

test("an ordinary remote Page offers Trash only once its placement is known", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Ordinary Page");
  history.replaceState(null, "", `/p/${PLAN}`);
  const placed = deferredAnswer();
  await boot(signedIn, { ...catalog, read_page: () => placed.promise });
  assert.ok(await until(() => pageAction("Copy link")));
  assert.equal(!!pageAction("Move to Trash"), false);
  await act(() => placed.resolve({ page_id: PLAN, kind: "page", breadcrumbs: [] }));
  assert.ok(await until(() => pageAction("Move to Trash")));
});

test("clicking Trash on a local draft preserves it when the host refuses deletion", async (t) => {
  cleanUp(t);
  t.after(() => delete globalThis.__createPage);
  const previousConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  t.after(() => (globalThis.confirm = previousConfirm));
  globalThis.__editor = editorSurface;
  const draft = fakeSession(PLAN, "one", "Local content", { draft: true });
  let leaves = 0;
  draft.leave = async () => leaves++;
  globalThis.__createPage = async () => draft;
  history.replaceState(null, "", "/?show=owned");
  const app = await boot(signedIn, {
    ...catalog,
    read_page: () => Response.json({ code: "page_not_found" }, { status: 404 }),
    delete_page: () =>
      Response.json({ error: "Forbidden", code: "permission_denied" }, { status: 403 }),
  });
  await settle();
  await click(newPage());
  assert.ok(await until(() => pageAction("Move to Trash")));
  await click(pageAction("Move to Trash"));
  await settle();
  assert.equal(toolCalls(app, "delete_page"), 1);
  assert.equal(leaves, 0);
  assert.equal(shownPagePath(), `/p/${PLAN}`);
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Local content");
  assert.ok(app.banners().length);
});

for (const registration of ["pending", "rejected"]) {
  test(`an owned ${registration} local draft offers Trash without remote placement`, async (t) => {
    cleanUp(t);
    t.after(() => delete globalThis.__createPage);
    globalThis.__editor = editorSurface;
    history.replaceState(null, "", "/?show=owned");
    const draft = fakeSession(PLAN, "one", "Untitled", { draft: true });
    globalThis.__createPage = async () => draft;
    const placed = deferredAnswer();
    const app = await boot(signedIn, {
      ...catalog,
      read_page: () => placed.promise,
    });
    await settle();
    await click(newPage());
    assert.ok(await until(() => pageAction("Copy link")));
    if (registration === "rejected") {
      // Rejected registration leaves no host Page for read_page to locate.
      await act(() =>
        placed.resolve(
          Response.json({ error: "Page not found", code: "page_not_found" }, { status: 404 }),
        ),
      );
      await settle();
    }
    assert.equal(toolCalls(app, "read_page"), 1);
    assert.ok(pageAction("Move to Trash"));
    assert.equal(toolCalls(app, "delete_page"), 0, "showing Trash does not delete the draft");
    await act(() => {
      draft.canDelete = false;
      draft.rename("Untitled");
    });
    await settle();
    assert.equal(!!pageAction("Move to Trash"), false, "the draft still needs owner capability");
    await act(() => {
      draft.canDelete = true;
      draft.authRequired = true;
      draft.rename("Untitled");
    });
    await settle();
    assert.equal(!!pageAction("Move to Trash"), false, "a signed-out draft cannot be discarded");
    await act(() => {
      draft.authRequired = false;
      draft.identity = { principal: "another-account" };
      draft.rename("Untitled");
    });
    await settle();
    assert.equal(!!pageAction("Move to Trash"), false, "another account cannot discard the draft");
  });
}

test("a rename shows when Back returns to the library", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  await boot(signedIn, gatedCatalog(gate, { pages: ROADMAP_AND_PLAN }));
  await settle();
  const session = fakeSession(ROADMAP, "one", "Roadmap");
  globalThis.__openPage = () => Promise.resolve(session);
  await openRow("Roadmap");
  assert.equal(document.querySelector("input.document-title")?.value, "Roadmap");
  session.rename("Roadmap v2");
  await settle();
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.deepEqual(rows(), ["Roadmap v2", "Plan"], "the new title paints from memory");
  gate.release();
  await settle();
});

test("the header's Go to field names the Project and the Page, apart, and a Project's own content has no prefix", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Design Doc");
  const projects = { list_projects: { projects: [{ project_id: PROJECT, title: "Search beta" }] } };
  const field = () => document.querySelector("button.pages-trigger.document-switcher");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  await boot(signedIn, {
    ...catalog,
    ...projects,
    read_page: { page_id: ROADMAP, project_id: PROJECT, kind: "page", breadcrumbs: [] },
  });
  await until(() => field()?.querySelector(".go-to-field-project"));
  assert.equal(field().querySelector(".go-to-field-label").textContent, "Search beta / Design Doc");
  // The Project and the Page are separate parts, so a long Project name is
  // cut before the Page's title.
  assert.equal(field().querySelector(".go-to-field-project").textContent, "Search beta");
  assert.match(field().querySelector(".go-to-field-dot")?.dataset.accent ?? "", /^[1-6]$/);
  assert.equal(field().querySelector(".go-to-field-label b").textContent, "Design Doc");
  assert.equal(field().getAttribute("aria-label"), "Go to, Search beta, Design Doc");
  assert.equal(field().querySelector(".go-to-field-label").getAttribute("aria-hidden"), "true");
});

test("the header's Go to field has no Project prefix on a Project's own content", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Search beta");
  const field = () => document.querySelector("button.pages-trigger.document-switcher");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const placed = deferredAnswer();
  await boot(signedIn, {
    ...catalog,
    list_projects: { projects: [{ project_id: PROJECT, title: "Search beta" }] },
    read_page: () => placed.promise,
  });
  await until(() => field()?.querySelector(".go-to-field-label"));
  placed.resolve({ page_id: ROADMAP, project_id: PROJECT, kind: "project", breadcrumbs: [] });
  await settle();
  assert.equal(field().querySelector(".go-to-field-project"), null);
  assert.equal(field().querySelector(".go-to-field-label").textContent, "Search beta");
  assert.equal(field().getAttribute("aria-label"), "Go to, Search beta");
});

test("Back from an open Page closes the switcher picker and hides it on the dashboard", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", "/");
  await boot(signedIn, { ...gatedCatalog({}), read_page: { breadcrumbs: [] } });
  await settle();
  assert.equal(document.querySelector(".pages-trigger"), null, "no Browse pill on /");
  await click(pageLinks()[0]);
  await settle();
  const switcher = document.querySelector("button.pages-trigger.document-switcher");
  assert.ok(switcher, "switcher chevron appears on an open Page");
  await click(switcher);
  await settle();
  assert.equal(switcher.getAttribute("aria-expanded"), "true");
  assert.ok(document.querySelector("dialog.page-picker[open]"));
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/");
  assert.equal(document.querySelector(".pages-trigger"), null);
  assert.equal(markup("dialog.page-picker[open]"), null);
});

test("a Page created in this tab finds its place once it registers", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  t.after(() => delete globalThis.__createPage);
  history.replaceState(null, "", "/?show=owned");
  const draft = fakeSession(PLAN, "one", "Untitled", { draft: true });
  globalThis.__createPage = () => Promise.resolve(draft);
  const app = await boot(signedIn, {
    ...gatedCatalog({}),
    // read_page can't find a draft the host hasn't registered.
    read_page: () =>
      draft.localPage.registered
        ? {
            page_id: PLAN,
            project_id: PROJECT,
            parent_id: null,
            kind: "page",
            breadcrumbs: [{ kind: "project", project_id: PROJECT, title: "Launch" }],
          }
        : Response.json({ error: "Page not found", code: "page_not_found" }, { status: 404 }),
  });
  await settle();
  await click(newPage());
  await settle();
  assert.equal(shownPagePath(), `/p/${PLAN}`);
  assert.ok(await until(() => pageAction("Move to…")), "Move to… is offered");
  assert.equal(toolCalls(app, "read_page"), 1, "asked once, and refused");
  assert.equal(markup(".breadcrumbs"), null);
  await click(pageAction("Move to…"));
  await settle();
  assert.match(document.body.textContent, /Wait for this Page to sync before moving it\./);
  assert.equal(toolCalls(app, "read_page"), 1, "Move to… doesn't ask for an unregistered draft");
  draft.rename("Untitled");
  await settle();
  assert.equal(toolCalls(app, "read_page"), 1, "nothing changed, so nothing is asked again");
  draft.register();
  await settle();
  assert.equal(toolCalls(app, "read_page"), 2, "asked again once it registered");
  assert.equal(
    (await until(() => document.querySelector(".breadcrumbs a")))?.textContent,
    "Launch",
    "the Page shows where it is",
  );
  assert.ok(pageAction("Move to…"));
});

test("a Page created in this tab is in the library when Back returns there", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  t.after(() => delete globalThis.__createPage);
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  await boot(signedIn, gatedCatalog(gate));
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
  globalThis.__createPage = () => Promise.resolve(fakeSession(PLAN, "one", "Untitled"));
  await click(newPage());
  await settle();
  assert.equal(shownPagePath(), `/p/${PLAN}`);
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.deepEqual(rows(), [], "the remembered rows lack the new Page, so none paint");
  gate.release();
  await settle();
  assert.deepEqual(rows(), ["Roadmap"]);
});

test("a library answer for another account sets no quota and checks the session", async (t) => {
  cleanUp(t);
  const full = { limit: 10, count: 10, trash_count: 0 };
  const notice = () => document.querySelector(".status-stack .quota-banner")?.textContent ?? null;
  const usage = () => document.querySelector(".account-usage")?.textContent ?? null;
  for (const answeredBy of ["one", "bob"]) {
    history.replaceState(null, "", "/?show=owned");
    const app = await boot(signedIn, {
      ...catalog,
      list_pages: {
        pages: [{ page_id: ROADMAP, title: "Roadmap" }],
        next_cursor: null,
        quota: full,
        principal: answeredBy,
      },
    });
    await settle();
    if (answeredBy === "one") {
      assert.match(notice() ?? "", /10 of 10 Pages/, "this account's quota shows");
      assert.match(usage() ?? "", /10 of 10 Pages/, "and its menu says so");
      assert.equal(sessionRequests(app), 1);
    } else {
      assert.equal(notice(), null, "Bob's quota is not this account's");
      assert.equal(usage(), null);
      assert.equal(sessionRequests(app), 2, "and the session is asked again");
    }
  }
});

test("usage lives in the account menu, and warns on the avatar near the limit", async (t) => {
  cleanUp(t);
  for (const [count, warned] of [
    [5, false],
    [9, true],
  ]) {
    history.replaceState(null, "", "/");
    await boot(signedIn, {
      ...catalog,
      list_pages: {
        pages: [{ page_id: ROADMAP, title: "Roadmap" }],
        next_cursor: null,
        quota: { limit: 10, count, trash_count: 0 },
        principal: "one",
      },
    });
    await settle();
    const summary = document.querySelector(".account-actions summary");
    assert.equal(
      summary.getAttribute("aria-label"),
      warned ? "Account, using 9 of 10 Pages" : "Account",
    );
    assert.equal(!!summary.querySelector(".account-usage-dot"), warned);
    assert.equal(document.querySelector(".quota-banner"), null, "no banner below the limit");
    const row = document.querySelector(".account-usage");
    assert.match(row.textContent, new RegExp(`${count} of 10 Pages`));
    assert.equal(!!row.querySelector(".account-usage-hint"), warned);
    await click(row);
    await settle();
    assert.equal(location.pathname + location.search, "/?show=owned", "the row opens every Page");
  }
});

test("the limit banner is the library's, with no usage row when creating is off", async (t) => {
  cleanUp(t);
  const banner = () => document.querySelector(".quota-banner")?.textContent ?? null;
  history.replaceState(null, "", "/");
  await boot(signedIn, {
    ...catalog,
    list_projects: {
      projects: [{ project_id: `prj_${ROADMAP}`, title: "Launch", role: "owner", page_count: 0 }],
      principal: "one",
    },
    list_pages: {
      pages: [{ page_id: ROADMAP, title: "Roadmap" }],
      next_cursor: null,
      quota: { limit: 0, count: 1, trash_count: 0 },
      principal: "one",
    },
  });
  await settle();
  assert.match(banner() ?? "", /Creating Pages is turned off/);
  assert.equal(document.querySelector(".account-usage"), null);
  assert.equal(document.querySelector(".account-usage-dot"), null);
  history.pushState(null, "", "/inbox");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(location.pathname, "/inbox");
  assert.equal(banner(), null, "the Inbox lists no Pages to review");
});

test("closing the switcher picker aborts its walk, whose late 401 starts no recovery", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const gate = {};
  const app = await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_pages: async (args) => {
      if (args.limit !== 100)
        return {
          pages: [{ page_id: ROADMAP, title: "Roadmap" }],
          next_cursor: null,
          principal: "one",
        };
      await gate.promise;
      return Response.json({ error: "Sign in required", code: "unauthenticated" }, { status: 401 });
    },
  });
  await settle();
  const sessions = sessionRequests(app);
  const projects = toolCalls(app, "list_projects");
  Object.assign(gate, closed());
  await click(document.querySelector("button.pages-trigger.document-switcher"));
  await settle();
  assert.ok(document.querySelector("dialog.page-picker[open]"), "the walk is in flight");
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
  gate.release();
  await settle();
  assert.equal(sessionRequests(app), sessions, "the cancelled walk's 401 checks no session");
  assert.equal(toolCalls(app, "list_projects"), projects, "and asks for no Projects");
});

test("a list_projects answer for another account checks the session, and stops at the cap", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/?show=owned");
  // The session check keeps saying this account, while every list_projects
  // answers for Bob: each answer starts or rearms one bounded recovery.
  const app = await boot(signedIn, {
    ...catalog,
    list_projects: {
      projects: [{ project_id: PROJECT, title: "His", document_id: ROADMAP }],
      next_cursor: null,
      principal: "bob",
    },
  });
  for (let i = 0; i < 4; i++) await settle();
  const sessions = sessionRequests(app);
  const projects = toolCalls(app, "list_projects");
  assert.equal(sessions, 2 + RECOVERY_RERUNS, "the first check, then one recovery and its reruns");
  assert.equal(projects, 2 + RECOVERY_RERUNS, "the library's ask, then one per check");
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(sessionRequests(app), sessions, "and then it stops");
  assert.equal(toolCalls(app, "list_projects"), projects);
  assert.doesNotMatch(document.body.textContent, /\bHis\b/, "Bob's Projects never show");
});

test("the switcher picker never repaints a walk past the age limit or after a 401", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const gate = {};
  const walk = [
    { page_id: ROADMAP, title: "Roadmap" },
    { page_id: PLAN, title: "Their plan", shared: true },
  ];
  await boot(signedIn, {
    ...gatedCatalog(gate),
    read_page: { breadcrumbs: [] },
    list_pages: async (args) => {
      if (gate.promise) await gate.promise;
      if (gate.refuse)
        return Response.json(
          { error: "Sign in required", code: "unauthenticated" },
          { status: 401 },
        );
      return {
        pages: args.limit === 100 ? walk : walk.slice(0, 1),
        next_cursor: null,
        principal: "one",
      };
    },
  });
  await settle();
  const switcher = () => document.querySelector("button.pages-trigger.document-switcher");
  // Go to's Recent: the walk's Pages but the open one, by title.
  const picked = () =>
    [...document.querySelectorAll("dialog.page-picker .picker-page > span:first-of-type")].map(
      (span) => span.textContent,
    );
  // Recent holds the place of its rows until the walk's first answer.
  const waiting = () =>
    document.querySelectorAll('dialog.page-picker [data-go-to-group="recent"] .go-to-skeleton-row')
      .length > 0;
  const reopen = async () => {
    await click(document.querySelector('button[aria-label="Close Go to"]'));
    await settle();
    Object.assign(gate, closed());
    await click(switcher());
    await settle();
  };
  await click(switcher());
  await settle();
  assert.deepEqual(picked(), ["Their plan"]);

  // Six minutes on: nothing remembered is young enough to paint.
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => realNow() + 6 * 60_000);
  await reopen();
  assert.deepEqual(picked(), [], "no rows from the last walk");
  assert.equal(waiting(), true);
  gate.release();
  await settle();
  assert.deepEqual(picked(), ["Their plan"]);
  t.mock.restoreAll();

  // A tool call refused as signed out, while the picker is closed.
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
  await click(document.querySelector("header a.brand"));
  await settle();
  delete gate.promise;
  gate.refuse = true;
  await click(document.querySelector('nav.home-lists a[href="/?show=shared"]'));
  await settle();
  gate.refuse = false;
  await click(button("Try again"));
  await settle();
  await click(pageLinks()[0]);
  await settle();
  Object.assign(gate, closed());
  await click(switcher());
  await settle();
  assert.deepEqual(picked(), [], "no rows from before the 401");
  assert.equal(waiting(), true);
  gate.release();
  await settle();
});

test("leaving a Page the host deleted or stopped sharing forgets it", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", "/?show=owned");
  const gate = {};
  await boot(signedIn, gatedCatalog(gate, { pages: ROADMAP_AND_PLAN }));
  await settle();
  const session = fakeSession(PLAN, "one", "Plan");
  globalThis.__openPage = () => Promise.resolve(session);
  await openRow("Plan");
  assert.ok(await until(() => pageAction("Copy link")), "the Page is open");
  // Its owner revoked this account's access: the session hides the Page.
  session.hidden = true;
  session.rename("Plan");
  await settle();
  Object.assign(gate, closed());
  history.back();
  await settle();
  assert.equal(location.pathname + location.search, "/?show=owned");
  assert.deepEqual(rows(), ["Roadmap"], "the hidden Page doesn't paint from memory");
  gate.release();
  await settle();
});

test("a 401 with the switcher picker open stops, says why while signed in, and closes once signed out", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  for (const signsOut of [false, true]) {
    history.replaceState(null, "", `/p/${ROADMAP}`);
    const server = { refuse: false, signedIn: true, refusals: 0 };
    // After 20 refusals the server answers 500 instead, which breaks a loop
    // so the count below fails the test rather than hanging the file.
    const refused = () =>
      ++server.refusals > 20
        ? Response.json({ error: "Stop", code: "internal" }, { status: 500 })
        : Response.json({ error: "Sign in required", code: "unauthenticated" }, { status: 401 });
    const app = await boot(
      () =>
        server.signedIn
          ? signedIn()
          : Response.json({ error: "Sign in required", code: "unauthenticated" }, { status: 401 }),
      {
        read_page: { breadcrumbs: [] },
        list_pages: () =>
          server.refuse
            ? refused()
            : {
                pages: [{ page_id: ROADMAP, title: "Roadmap" }],
                next_cursor: null,
                principal: "one",
              },
        list_projects: () =>
          server.refuse ? refused() : { projects: [], next_cursor: null, principal: "one" },
      },
    );
    await settle();
    // From here every tool call is refused as signed out; the session check
    // still says signed in, or says signed out too.
    server.refuse = true;
    server.signedIn = !signsOut;
    const from = app.requests.length;
    const switcher = document.querySelector("button.pages-trigger.document-switcher");
    await click(switcher);
    // Two seconds of real time: a loop would make hundreds of requests.
    for (let i = 0; i < 20; i++) await settle();
    const made = listings(app.requests, from);
    const label = signsOut ? "signed out" : "signed in";
    // The walk's 401 starts one recovery. Each of its list_projects is
    // refused too, which reruns it up to the cap and then stops.
    assert.ok(made.list_pages <= 2, `${label}: ${made.list_pages} list_pages`);
    assert.ok(
      made.list_projects <= 1 + RECOVERY_RERUNS,
      `${label}: ${made.list_projects} list_projects`,
    );
    if (signsOut) {
      assert.equal(markup("dialog.page-picker[open]"), null, `${label}: closed`);
      assert.equal(document.querySelector(".account-actions"), null, `${label}: signed out`);
    } else {
      // Still signed in: the picker stays open, lists nothing and says why.
      assert.ok(document.querySelector("dialog.page-picker[open]"), `${label}: open`);
      assert.equal(
        document.querySelector("dialog.page-picker .picker-error")?.textContent,
        SIGNED_OUT_MESSAGE,
      );
      assert.equal(document.querySelectorAll("dialog.page-picker .picker-page").length, 0);
      await click(document.querySelector('button[aria-label="Close Go to"]'));
      await settle();
    }
  }
});

test("a switcher walk answered for another account says to retry once the session is the same", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const app = await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_pages: (args) => ({
      pages: [{ page_id: ROADMAP, title: args.limit === 100 ? "Bob's" : "Roadmap" }],
      next_cursor: null,
      principal: args.limit === 100 ? "bob" : "one",
    }),
  });
  await settle();
  const from = app.requests.length;
  const sessions = sessionRequests(app);
  await click(document.querySelector("button.pages-trigger.document-switcher"));
  for (let i = 0; i < 6; i++) await settle();
  const error = () => document.querySelector("dialog.page-picker .picker-error")?.textContent;
  assert.ok(markup("dialog.page-picker[open]"), "the picker stays open");
  assert.equal(error(), SAME_ACCOUNT_MESSAGE);
  assert.equal(document.querySelectorAll("dialog.page-picker .picker-page").length, 0);
  assert.equal(listings(app.requests, from).list_pages, 1, "one walk, and no other");
  assert.ok(sessionRequests(app) > sessions, "the session was checked");
  // Reopening is the retry: one more walk.
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
  await click(document.querySelector("button.pages-trigger.document-switcher"));
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(listings(app.requests, from).list_pages, 2);
  assert.equal(error(), SAME_ACCOUNT_MESSAGE);
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
});

test("a switcher walk's session check that answers counts, even when the Projects request after it fails", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const server = { projectsFail: false };
  const app = await boot(signedIn, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_pages: (args) => ({
      pages: [{ page_id: ROADMAP, title: args.limit === 100 ? "Bob's" : "Roadmap" }],
      next_cursor: null,
      principal: args.limit === 100 ? "bob" : "one",
    }),
    list_projects: () =>
      server.projectsFail
        ? Response.json({ error: "Service unavailable" }, { status: 500 })
        : { projects: [], next_cursor: null, principal: "one" },
  });
  await settle();
  server.projectsFail = true;
  const from = app.requests.length;
  await click(document.querySelector("button.pages-trigger.document-switcher"));
  for (let i = 0; i < 6; i++) await settle();
  assert.ok(listings(app.requests, from).list_projects >= 1, "the check asked for the Projects");
  assert.equal(
    document.querySelector("dialog.page-picker .picker-error")?.textContent,
    SAME_ACCOUNT_MESSAGE,
  );
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
});

test("a switcher walk answered for another account says so when the session check fails", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  let sessions = 0;
  const session = () =>
    sessions++ === 0
      ? signedIn()
      : Response.json({ error: "Service unavailable" }, { status: 500 });
  const app = await boot(session, {
    ...catalog,
    read_page: { breadcrumbs: [] },
    list_pages: (args) => ({
      pages: [{ page_id: ROADMAP, title: args.limit === 100 ? "Bob's" : "Roadmap" }],
      next_cursor: null,
      principal: args.limit === 100 ? "bob" : "one",
    }),
  });
  await settle();
  const from = app.requests.length;
  await click(document.querySelector("button.pages-trigger.document-switcher"));
  for (let i = 0; i < 6; i++) await settle();
  const error = () => document.querySelector("dialog.page-picker .picker-error")?.textContent;
  assert.ok(markup("dialog.page-picker[open]"), "the picker stays open");
  assert.equal(error(), CHECK_FAILED_MESSAGE, "it never claims the account is the same");
  assert.equal(document.querySelectorAll("dialog.page-picker .picker-page").length, 0);
  assert.equal(listings(app.requests, from).list_pages, 1, "one walk, and no other");
  assert.ok(sessions > 1, "the session was checked");
  await click(document.querySelector('button[aria-label="Close Go to"]'));
  await settle();
});

test("a 401 during recovery still ends with the account's Projects shown", async (t) => {
  cleanUp(t);
  // A search lists the Projects its text matches, whatever list_pages says.
  history.replaceState(null, "", "/?q=Launch");
  const server = { refusePages: false, projectRefusals: 0 };
  const refused = () =>
    Response.json({ error: "Sign in required", code: "unauthenticated" }, { status: 401 });
  const app = await boot(signedIn, {
    list_pages: () =>
      server.refusePages
        ? refused()
        : { pages: [{ page_id: ROADMAP, title: "Roadmap" }], next_cursor: null, principal: "one" },
    // Recovery's own list_projects is refused once, which resets the list
    // under it; the rearmed recovery asks again.
    list_projects: () =>
      server.projectRefusals-- > 0
        ? refused()
        : {
            projects: [{ project_id: PROJECT, title: "Launch", document_id: ROADMAP }],
            next_cursor: null,
            principal: "one",
          },
  });
  await settle();
  await leaveForPage(PLAN);
  server.refusePages = true;
  // Back's own list_projects and recovery's first one are refused.
  server.projectRefusals = 2;
  const projects = toolCalls(app, "list_projects");
  history.back();
  await settle();
  await settle();
  assert.equal(toolCalls(app, "list_projects"), projects + 3, "Back, recovery, and its rerun");
  const matched = () =>
    [...document.querySelectorAll(".library-matching-project-link")].map(
      (link) => link.textContent,
    );
  await until(() => matched().includes("Launch"));
  assert.ok(matched().includes("Launch"), `the Projects show: ${matched().join(", ")}`);
});

test("Trash has its own address, and header omni search leaves it for the search results", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  await boot(signedIn, {
    ...catalog,
    list_pages: (args) => {
      if (args.in_trash)
        return {
          pages: [{ page_id: PLAN, title: "Old draft", trashed_at: new Date().toISOString() }],
          next_cursor: null,
          principal: "one",
        };
      const all = [{ page_id: ROADMAP, title: "Roadmap" }];
      const q = (args.query || "").toLowerCase();
      return {
        pages: q ? all.filter((p) => p.title.toLowerCase().includes(q)) : all,
        next_cursor: null,
        principal: "one",
      };
    },
    list_projects: {
      projects: [{ project_id: PROJECT, title: "Launch", document_id: PLAN }],
      next_cursor: null,
      principal: "one",
    },
  });
  await settle();
  assert.equal(document.querySelector(".pages-trigger"), null);
  // Pressing / focuses the header omni search on dashboard screens.
  await act(() =>
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "/", bubbles: true })),
  );
  assert.equal(document.activeElement, document.querySelector('header input[type="search"]'));

  const heading = () => document.querySelector("main h1")?.firstChild?.textContent;
  await click(document.querySelector('nav.home-lists a[href="/trash"]'));
  await settle();
  assert.equal(location.pathname + location.search, "/trash", "Trash is an address");
  assert.equal(document.title, "Trash · Pages");
  assert.equal(heading(), "Trash");
  assert.equal(document.querySelector("main h1 .library-list-note")?.textContent, "1 Page");
  assert.ok(document.querySelector("main.index-view.library-view.trash-view"));
  assert.equal(markup('[role="group"][aria-label="Show"]'), null, "Trash has no tab row");
  assert.equal(document.querySelector(".pages-trigger"), null, "no Browse pill in Trash");
  assert.deepEqual(
    [...document.querySelectorAll(".trash-row .trash-row-title")].map((node) => node.textContent),
    ["Old draft"],
  );
  // Back returns to Home, and Forward to Trash.
  history.back();
  await settle();
  assert.equal(location.pathname, "/");
  assert.ok(document.querySelector("main.library-home"), "Back from Trash shows Home");
  history.forward();
  await settle();
  assert.equal(location.pathname, "/trash");
  assert.equal(heading(), "Trash");

  // Typing in header Omni Search from Trash transitions directly back to the library with the query.
  const search = document.querySelector('header input[type="search"]');
  assert.ok(search);
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  await act(() => {
    set.call(search, "road");
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await settle();
  assert.equal(heading(), "Search results");
  assert.equal(location.pathname + location.search, "/?q=road");
  assert.equal(document.querySelector('header input[type="search"]').value, "road");

  // Trash's Home link goes to Home, and a visit to Trash clears the stale
  // library query from the header search input.
  await click(document.querySelector("main a.index-back-link"));
  await settle();
  assert.ok(document.querySelector("main.library-home"));
  await click(document.querySelector('nav.home-lists a[href="/trash"]'));
  await settle();
  assert.equal(heading(), "Trash");
  assert.equal(document.querySelector('header input[type="search"]').value, "");
  await click(document.querySelector("main a.index-back-link"));
  await settle();
  assert.equal(location.pathname, "/", "Trash's Home link goes to Home");
});

test("/trash opens from a pasted link and a reload, without importing the editor", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/trash/");
  const before = globalThis.__editorImports ?? 0;
  const app = await boot(signedIn, {
    ...catalog,
    list_pages: (args) => ({
      pages: args.in_trash ? [] : [{ page_id: ROADMAP, title: "Roadmap" }],
      next_cursor: null,
      principal: "one",
    }),
  });
  await settle();
  assert.equal(location.pathname, "/trash", "the trailing slash is dropped");
  assert.equal(document.querySelector("main h1")?.textContent, "Trash");
  assert.match(document.querySelector("main")?.textContent ?? "", /Trash is empty\./);
  assert.equal(document.querySelector("main h1 .library-list-note"), null, "no count when empty");
  assert.equal(button("Empty Trash"), undefined, "nothing to empty");
  assert.equal(globalThis.__editorImports ?? 0, before, "/trash imported the editor");
  assert.deepEqual(app.banners(), []);
});

test("an address that names nothing lands on Home and says the link is not valid", async (t) => {
  cleanUp(t);
  for (const path of ["/nowhere", "/p/not-a-page", "/project/nope"]) {
    history.replaceState(null, "", path);
    const app = await boot(signedIn, catalog);
    await settle();
    assert.equal(location.pathname + location.search, "/", `${path} lands on Home's address`);
    assert.ok(document.querySelector("main.library-home"), `${path} shows Home`);
    assert.deepEqual(app.banners(), ["This Page link is not valid."], path);
  }
});

test("Move to… opens nothing if the account changed while read_page was asked", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const who = { current: "one" };
  history.replaceState(null, "", "/?show=owned");
  const placed = deferredAnswer();
  let asks = 0;
  await boot(accountSession(who), {
    ...gatedCatalog({}, { who, pages: ROADMAP_AND_PLAN }),
    // The open's own ask is refused, so only Move to…'s ask can place it.
    read_page: () =>
      ++asks === 1
        ? Response.json({ error: "Page not found", code: "page_not_found" }, { status: 404 })
        : placed.promise,
  });
  await settle();
  globalThis.__openPage = (id) => Promise.resolve(fakeSession(id, "one", "Plan"));
  await openRow("Plan");
  await click(await until(() => pageAction("Move to…")));
  assert.equal(asks, 2, "Move to… asked read_page");
  // Move to… waits on read_page; meanwhile another window signs in as Bob.
  who.current = "bob";
  await sessionCheck();
  // Plain timers, not act(): an opened dialog's loads must not be able to
  // hold this test past its assertion.
  placed.resolve({
    page_id: PLAN,
    project_id: PROJECT,
    kind: "page",
    breadcrumbs: [{ kind: "project", project_id: PROJECT, title: "Launch" }],
  });
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const dialog = markup(".move-dialog");
  // A dialog opened by mistake is closed first, so its loads can't keep the
  // file running past the failure.
  if (dialog) await click(document.querySelector(`.move-dialog button[aria-label^="Close"]`));
  assert.equal(dialog, null, "no dialog for Bob");
  assert.match(document.body.textContent, /Sign in with this Page's original account to move it\./);
  assert.equal(markup(".breadcrumbs"), null, "nor the answer's location");
});

test("creating a Project reuses the create_project receipt without an extra get_project round trip", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    return fakeSession(id, "one", "Brand new Project");
  };
  history.replaceState(null, "", "/");
  const app = await boot(signedIn, {
    ...catalog,
    create_project: ({ title }) => ({
      project_id: PROJECT,
      document_id: ROADMAP,
      title,
      description: "",
      role: "owner",
      revision: 1,
    }),
    read_page: ({ page_id }) => ({
      page_id,
      project_id: PROJECT,
      kind: "project",
      breadcrumbs: [],
    }),
    get_project: () => {
      throw new Error(
        "should not call get_project when create_project receipt carries document_id",
      );
    },
  });
  await settle();
  const createBtn = newProject();
  assert.ok(createBtn, "the header's New menu offers a Project");
  await click(createBtn);
  const titleInput = await until(() => document.querySelector(".container-dialog input"));
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(titleInput, "Fast Project");
    titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const submit = [...document.querySelectorAll(".container-dialog button")].find(
    (b) => b.textContent?.trim() === "Create Project",
  );
  await click(submit);
  await until(() => document.querySelector(".document-print-title"));
  assert.deepEqual(opened, [ROADMAP]);
  assert.equal(toolCalls(app, "create_project"), 1);
  assert.equal(toolCalls(app, "get_project"), 0, "skips redundant get_project round trip");
  assert.equal(shownPagePath(), `/project/${PROJECT}?doc=1`);
  assert.ok(
    await until(() => pageAction("Delete Project…")),
    "receipt-derived owner role enables Delete Project… without calling get_project",
  );
});

test("creating a Project falls back to get_project when the receipt omits document_id", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    return fakeSession(id, "one", "Fallback Project");
  };
  history.replaceState(null, "", "/");
  const app = await boot(signedIn, {
    ...catalog,
    create_project: ({ title }) => ({
      project_id: PROJECT,
      title,
    }),
    get_project: () => ({
      project_id: PROJECT,
      document_id: ROADMAP,
      title: "Fallback Project",
      role: "owner",
      revision: 1,
    }),
    read_page: ({ page_id }) => ({
      page_id,
      project_id: PROJECT,
      kind: "project",
      breadcrumbs: [],
    }),
  });
  await settle();
  await click(newProject());
  const titleInput = await until(() => document.querySelector(".container-dialog input"));
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(titleInput, "Fallback Project");
    titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const submit = [...document.querySelectorAll(".container-dialog button")].find(
    (b) => b.textContent?.trim() === "Create Project",
  );
  await click(submit);
  await until(() => document.querySelector(".document-print-title"));
  assert.deepEqual(opened, [ROADMAP]);
  assert.equal(toolCalls(app, "create_project"), 1);
  assert.equal(
    toolCalls(app, "get_project"),
    1,
    "falls back to get_project when document_id is absent",
  );
  assert.equal(shownPagePath(), `/project/${PROJECT}?doc=1`);
});

test("renaming a Project updates its Home cover immediately on return", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", "/");
  let projectTitle = "Launch";
  let holdList = false;
  const pendingLists = [];
  const projects = () => [
    { project_id: PROJECT, document_id: ROADMAP, title: projectTitle, role: "owner" },
  ];
  const session = fakeSession(ROADMAP, "one", "Launch");
  globalThis.__openPage = () => Promise.resolve(session);
  await boot(signedIn, {
    list_pages: () => ({ pages: [], principal: signedIn.principal }),
    list_projects: () => {
      if (!holdList) return { projects: projects(), principal: signedIn.principal };
      return new Promise((resolve) => {
        pendingLists.push(() => resolve({ projects: projects(), principal: signedIn.principal }));
      });
    },
    get_project: () => ({
      project_id: PROJECT,
      document_id: ROADMAP,
      title: projectTitle,
      role: "owner",
      revision: 0,
    }),
    read_page: ({ page_id }) => ({
      page_id,
      project_id: PROJECT,
      kind: "project",
      breadcrumbs: [{ kind: "project", project_id: PROJECT, title: projectTitle }],
    }),
  });
  await settle();
  // The Project's entry on Home, as a row or as a cover.
  const projectName = () =>
    document.querySelector(".home [data-accent] .index-row-link, .home .home-project-title")
      ?.textContent;
  assert.equal(projectName(), "Launch", "initial Project title shows on the dashboard");
  // Open the Project, rename its content document, and return while the
  // refreshed list_projects response is still in flight.
  history.pushState(null, "", `/project/${PROJECT}?doc=1`);
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await until(() => document.querySelector("input.document-title")?.value === "Launch");
  holdList = true;
  session.rename("Launch v2");
  await settle();
  history.back();
  await settle();
  assert.equal(location.pathname, "/");
  assert.equal(
    projectName(),
    "Launch v2",
    "projectList.retitle shows the renamed title before list_projects resolves",
  );
  projectTitle = "Launch v2";
  holdList = false;
  for (const release of pendingLists.splice(0)) release();
  await settle();
  assert.equal(projectName(), "Launch v2");
});

test("Back from a regular Page requests list_projects immediately without waiting for close", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  history.replaceState(null, "", "/");
  let listProjectCalls = 0;
  let finishClose;
  const session = fakeSession(ROADMAP, "one", "Loose note");
  session.close = () =>
    new Promise((resolve) => {
      finishClose = resolve;
    });
  globalThis.__openPage = () => Promise.resolve(session);
  await boot(signedIn, {
    list_pages: () => ({
      pages: [{ page_id: ROADMAP, title: "Loose note", updated_at: "2026-06-01T00:00:00Z" }],
      principal: signedIn.principal,
    }),
    list_projects: () => {
      listProjectCalls += 1;
      return {
        projects: [{ project_id: PROJECT, document_id: OTHER, title: "Launch", role: "owner" }],
        principal: signedIn.principal,
      };
    },
    read_page: ({ page_id }) => ({ page_id, kind: "page", breadcrumbs: [] }),
  });
  await settle();
  history.pushState(null, "", `/p/${ROADMAP}`);
  window.dispatchEvent(new window.PopStateEvent("popstate"));
  await until(() => document.querySelector("input.document-title")?.value === "Loose note");
  const beforeBack = listProjectCalls;
  history.back();
  await settle();
  assert.equal(location.pathname, "/");
  assert.equal(
    listProjectCalls - beforeBack,
    1,
    "list_projects fires immediately on Back from a regular Page even while close() is pending",
  );
  finishClose?.();
  await settle();
});

test("a Project's listing that the host refuses gives way to the Project's document screen", async (t) => {
  cleanUp(t);
  const deletedProject = "prj_3d2f8c10-4b7a-4e92-8f61-9a0b1c2d3e4f";
  history.replaceState(null, "", `/project/${deletedProject}/Archive?sort=title`);
  const launchDoc = "2b160b47-6df1-4983-81eb-489ca5a26812";
  let deleted = false;
  let missingProjectPageCalls = 0;
  const refused = () =>
    Response.json({ error: "Project not found", code: "project_not_found" }, { status: 404 });
  const app = await boot(signedIn, {
    list_pages: (args) => {
      if (deleted && args?.project_id === deletedProject) {
        missingProjectPageCalls += 1;
        return refused();
      }
      return { pages: [], next_cursor: null, principal: "one" };
    },
    get_project: refused,
    list_projects: () => ({
      projects: deleted
        ? [{ project_id: PROJECT, document_id: launchDoc, title: "Launch", role: "owner" }]
        : [
            { project_id: deletedProject, document_id: ROADMAP, title: "Archive", role: "owner" },
            { project_id: PROJECT, document_id: launchDoc, title: "Launch", role: "owner" },
          ],
      next_cursor: null,
      principal: "one",
    }),
  });
  await settle();
  const banner = () => document.querySelector(".library-project-banner h1")?.textContent;
  assert.equal(banner(), "Archive", "the Project's banner shows before deletion");
  assert.equal(
    location.pathname + location.search,
    `/project/${deletedProject}/Archive?sort=title`,
  );
  assert.equal(toolCalls(app, "get_project"), 0, "a listing opens no document");

  // Delete the Project externally, then come back to the tab.
  deleted = true;
  const entries = history.length;
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  assert.ok(await until(() => document.querySelector(".no-access")), "the No access screen");
  assert.equal(missingProjectPageCalls, 1);
  assert.equal(banner(), undefined, "the listing left the screen");
  assert.equal(shownPagePath(), `/project/${deletedProject}?doc=1`);
  assert.equal(history.length, entries, "the refused listing's entry is replaced");
  assert.equal(toolCalls(app, "get_project"), 1);

  // Returning to the tab asks for the refused listing no more.
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  await settle();
  assert.equal(missingProjectPageCalls, 1, "tab return does not repeat 404 list_pages");

  // The Project is the account's again: the next return shows its listing.
  deleted = false;
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  assert.ok(await until(() => banner() === "Archive"), "the listing is back");
  assert.equal(document.querySelector(".no-access"), null);
  assert.equal(location.pathname + location.search, `/project/${deletedProject}/Archive`);
  assert.equal(history.length, entries);
  assert.equal(toolCalls(app, "get_project"), 1, "the listing opens no document");
});

test("a Project the first list_projects answer lacks is asked for again once its listing answers", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", `/project/${PROJECT}`);
  let asked = 0;
  const app = await boot(signedIn, {
    list_pages: () => ({ pages: [], next_cursor: null, principal: "one" }),
    // list_projects learns this Project from the hint its listing writes.
    list_projects: () => ({
      projects:
        ++asked === 1
          ? []
          : [{ project_id: PROJECT, document_id: ROADMAP, title: "Launch", role: "owner" }],
      next_cursor: null,
      principal: "one",
    }),
  });
  const banner = () => document.querySelector(".library-project-banner h1")?.textContent;
  assert.ok(await until(() => banner() === "Launch"), "the banner names the Project");
  await settle();
  assert.equal(toolCalls(app, "list_projects"), 2, "one more request, and no loop");
  assert.equal(location.pathname + location.search, `/project/${PROJECT}`);
});

const previewCatalog = {
  ...catalog,
  list_pages: {
    ...catalog.list_pages,
    pages: [{ page_id: PREVIEW_PAGE, title: "Private plan" }],
  },
};

test("a dashboard click starts the editor without showing host text before the draft list answers", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  const list = deferredAnswer();
  t.mock.method(localCatalog, "list", () => list.promise);
  const draft = { principal: "one", page_id: PREVIEW_PAGE, pending: true, title: "My draft" };
  const load = t.mock.method(localCatalog, "load", async () =>
    new TextEncoder().encode(JSON.stringify(draft)),
  );
  let opened;
  globalThis.__openPage = (id) => {
    opened = id;
    return new Promise(() => {});
  };
  const app = await boot(signedIn, previewCatalog, { connect: () => previewAnswer("one") });
  await settle();
  await openRow("Private plan");
  assert.equal(opened, PREVIEW_PAGE);
  assert.equal(showing(), false);
  list.resolve(["draft"]);
  await settle();
  assert.ok(load.mock.callCount());
  assert.equal(showing(), false);
  assert.equal(toolCalls(app, "/api/connect"), 0);
});

test("a failed local listing cannot authorize an early dashboard preview", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  t.mock.method(localCatalog, "list", async () => {
    throw Error("storage blocked");
  });
  globalThis.__openPage = () => new Promise(() => {});
  const app = await boot(signedIn, previewCatalog, { connect: () => previewAnswer("one") });
  await settle();
  await openRow("Private plan");
  assert.equal(showing(), false);
  assert.equal(toolCalls(app, "/api/connect"), 0);
});

for (const when of ["closing", "rereading", "refreshed", "unrelated"]) {
  test(`dashboard preview around a local checkpoint: ${when}`, async (t) => {
    cleanUp(t);
    globalThis.__editor = editorSurface;
    const leaving = when === "unrelated" ? ROADMAP : PREVIEW_PAGE;
    history.replaceState(null, "", `/p/${leaving}`);
    const close = deferredAnswer(),
      reread = deferredAnswer();
    const session = fakeSession(leaving, "one", "Private plan");
    session.leave = () => close.promise;
    let reads = 0,
      opens = 0;
    t.mock.method(localCatalog, "list", async () => (++reads > 2 ? reread.promise : []));
    globalThis.__openPage = () =>
      ++opens === 1 ? Promise.resolve(session) : new Promise(() => {});
    const app = await boot(
      signedIn,
      { ...previewCatalog, read_page: { page_id: leaving, kind: "page", breadcrumbs: [] } },
      { connect: () => previewAnswer("one") },
    );
    assert.ok(await until(() => document.querySelector("input.document-title")));
    history.pushState(null, "", "/");
    await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
    await settle();
    assert.equal(reads, 2);
    if (when === "rereading" || when === "refreshed") {
      close.resolve();
      assert.ok(await until(() => reads === 3));
    }
    if (when === "refreshed") {
      reread.resolve([]);
      await settle();
    }
    await openRow("Private plan");
    const preview = when === "unrelated" || when === "refreshed";
    assert.equal(toolCalls(app, "/api/connect"), preview ? 1 : 0);
    assert.equal(showing(), preview);
    assert.equal(opens, when === "closing" ? 1 : 2);
    close.resolve();
    reread.resolve([]);
    await settle();
    assert.equal(opens, 2);
  });
}

for (const [from, gesture] of [
  ["search", "pointerdown"],
  ["another link", "pointerover"],
  ["candidate", "tab"],
]) {
  test(`dashboard focus transfer from ${from} during ${gesture}`, async (t) => {
    cleanUp(t);
    history.replaceState(null, "", "/");
    t.mock.method(localCatalog, "list", async () => []);
    globalThis.__openPage = () => new Promise(() => {});
    const path = `/api/pages/${PREVIEW_PAGE}/open-preview`;
    const app = await boot(signedIn, previewCatalog, {
      connect: () => new Promise(() => {}),
      paths: { [path]: () => previewAnswer("one") },
    });
    await settle();
    const row = pageLinks()[0];
    const other = document.createElement(from === "another link" ? "a" : "input");
    if (from === "another link") {
      other.href = "#";
      other.dataset.warmPage = "other";
    }
    document.body.append(other);
    t.after(() => other.remove());
    await act(() => {
      if (gesture === "tab") row.focus();
      else {
        other.focus();
        row.dispatchEvent(
          Object.assign(new window.Event(gesture, { bubbles: true }), {
            pointerType: gesture === "pointerdown" ? "touch" : "mouse",
            isPrimary: true,
          }),
        );
      }
    });
    await settle();
    assert.equal(toolCalls(app, path), 1);
    await act(() => {
      (gesture === "tab" ? other : row).focus();
    });
    await openRow("Private plan");
    assert.equal(document.body.textContent.includes(SECRET), gesture !== "tab");
  });
}

test("scrolling cancels a dashboard touch read and a later click cannot reuse it", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  t.mock.method(localCatalog, "list", async () => []);
  globalThis.__openPage = () => new Promise(() => {});
  const path = `/api/pages/${PREVIEW_PAGE}/open-preview`;
  const passive = deferredAnswer();
  const app = await boot(signedIn, previewCatalog, {
    connect: () => new Promise(() => {}),
    paths: { [path]: () => passive.promise },
  });
  await settle();
  const row = pageLinks()[0];
  const touch = (type) =>
    row.dispatchEvent(
      Object.assign(new window.Event(type, { bubbles: true }), {
        pointerType: "touch",
        isPrimary: true,
      }),
    );
  await act(() => {
    touch("pointerdown");
  });
  assert.equal(toolCalls(app, path), 1);
  await act(() => {
    touch("pointercancel");
  });
  passive.resolve(previewAnswer("one"));
  await openRow("Private plan");
  assert.equal(showing(), false);
  assert.equal(toolCalls(app, "/api/connect"), 1);
});

for (const [name, owner] of [
  ["same account", "one"],
  ["different account", "two"],
]) {
  test(`dashboard pointer intent with a preview for the ${name}`, async (t) => {
    cleanUp(t);
    t.mock.method(localCatalog, "list", async () => []);
    globalThis.__openPage = () => new Promise(() => {});
    history.replaceState(null, "", "/");
    const fresh = deferredAnswer();
    const path = `/api/pages/${PREVIEW_PAGE}/open-preview`;
    const app = await boot(signedIn, previewCatalog, {
      connect: () => fresh.promise,
      paths: { [path]: () => previewAnswer(owner) },
    });
    await settle();
    assert.equal(toolCalls(app, path), 0);
    const row = pageLinks()[0];
    await act(() => {
      row.dispatchEvent(
        Object.assign(new window.Event("pointerover", { bubbles: true }), { pointerType: "mouse" }),
      );
    });
    await settle();
    assert.equal(toolCalls(app, path), 1);
    assert.equal(toolCalls(app, "/api/connect"), 0);
    assert.equal(showing(), false);
    await openRow("Private plan");
    assert.equal(toolCalls(app, "/api/connect"), 1);
    assert.equal(document.body.textContent.includes(SECRET), owner === "one");
    fresh.resolve(Response.json({ error: "Denied" }, { status: 403 }));
    await settle();
    assert.equal(showing(), false);
  });
}

for (const route of ["boot", "library"]) {
  test(`the ${route} preview shows a saved module image and only the library prepares the renderer`, async (t) => {
    t.mock.method(localCatalog, "list", async () => []);
    t.after(() => delete globalThis.__openPage);
    const answer = deferredAnswer();
    const who = { current: "one" };
    if (route === "boot") await bootPreview(who, answer);
    else {
      history.replaceState(null, "", "/");
      globalThis.__openPage = () => new Promise(() => {});
      await boot(accountSession(who), previewCatalog, { connect: () => answer.promise });
      await settle();
      await openRow("Private plan");
    }
    const response = await previewAnswer("one").json();
    response.preview.blocks[0].content = [["figure", { "data-view": "plot" }, "plot"]];
    response.view_snapshots = {
      plot: { executable: true, light: { asset_id: "a".repeat(64), width: 720, height: 400 } },
    };
    answer.resolve(Response.json(response));
    await settle();
    const image = document.querySelector(".page-preview .preview-view img");
    assert.ok(image);
    assert.equal(image.dataset.prepared, route === "library" ? "yes" : undefined);
  });
}

test("a dashboard click shows fresh preview content only for the current account", async (t) => {
  t.mock.method(localCatalog, "list", async () => []);
  t.after(() => delete globalThis.__openPage);
  history.replaceState(null, "", "/");
  const who = { current: "one" };
  globalThis.__openPage = () => new Promise(() => {});
  const answer = deferredAnswer();
  const app = await boot(accountSession(who), previewCatalog, { connect: () => answer.promise });
  await settle();
  assert.equal(toolCalls(app, "/api/connect"), 0, "no speculative Page reads");
  await openRow("Private plan");
  assert.equal(toolCalls(app, "/api/connect"), 1);
  assert.equal(showing(), false);
  answer.resolve(previewAnswer("one"));
  await settle();
  assert.ok(document.body.textContent.includes(SECRET));
  who.current = "two";
  await sessionCheck();
  assert.equal(showing(), false);
});

test("leaving a dashboard Page before adoption cancels discovery and ignores a late preview", async (t) => {
  t.mock.method(localCatalog, "list", async () => []);
  t.after(() => delete globalThis.__openPage);
  history.replaceState(null, "", "/");
  globalThis.__openPage = () => new Promise(() => {});
  const answer = deferredAnswer();
  let signal;
  await boot(accountSession({ current: "one" }), previewCatalog, {
    connect: (init) => {
      signal = init.signal;
      return answer.promise;
    },
  });
  await settle();
  await openRow("Private plan");
  assert.equal(signal.aborted, false);
  history.pushState(null, "", "/");
  await act(() => window.dispatchEvent(new window.PopStateEvent("popstate")));
  await settle();
  assert.equal(signal.aborted, true);
  answer.resolve(previewAnswer("one"));
  await settle();
  assert.equal(showing(), false);
});

const EMPTY_LIBRARY = {
  ...catalog,
  list_pages: { pages: [], next_cursor: null, principal: "one" },
};
const waitingOnProjects = () => !!document.querySelector(".library-body .nb-skeleton");

test("the same account signing back in asks for its Projects again", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  let signedOut = false;
  const app = await boot(
    () => (signedOut ? Response.json({ error: "Sign in required" }, { status: 401 }) : signedIn()),
    EMPTY_LIBRARY,
  );
  await settle();
  assert.equal(waitingOnProjects(), false);
  signedOut = true;
  await sessionCheck();
  assert.equal(markup(".library-view"), null, "signed out");
  const projects = toolCalls(app, "list_projects");
  signedOut = false;
  await sessionCheck();
  await settle();
  assert.ok(document.querySelector(".library-view"));
  assert.equal(toolCalls(app, "list_projects"), projects + 1);
  assert.equal(waitingOnProjects(), false, "the skeleton gives way to the answer");
});

test("a refusal whose session check goes unanswered offers the Projects again", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  let refuse = true;
  let down = false;
  const app = await boot(
    () => (down ? Response.json({ error: "Down" }, { status: 503 }) : signedIn()),
    {
      ...EMPTY_LIBRARY,
      list_projects: () => {
        if (!refuse) return catalog.list_projects;
        // The session check that follows this refusal finds the host down.
        down = true;
        return Response.json(
          { error: "Sign in required", code: "unauthenticated" },
          { status: 401 },
        );
      },
    },
  );
  const failed = () => /Your Projects didn’t load\./.test(document.body.textContent);
  await until(failed);
  assert.equal(failed(), true, "nothing else asks, so the screen says so");
  assert.equal(waitingOnProjects(), false);
  const projects = toolCalls(app, "list_projects");
  refuse = false;
  await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Try again"));
  await settle();
  assert.equal(toolCalls(app, "list_projects"), projects + 1);
  assert.equal(failed(), false);
  assert.equal(waitingOnProjects(), false);
});

/** An empty library whose answers and session name `who.current`; its
 * Projects name `owner()`, when given. */
const bootEmptyAs = (who, owner = () => who.current) =>
  boot(accountSession(who), {
    ...EMPTY_LIBRARY,
    list_pages: () => ({ pages: [], next_cursor: null, principal: who.current }),
    list_projects: () => ({ projects: [], next_cursor: null, principal: owner() }),
  });
const projectsFailed = () => /Your Projects didn’t load\./.test(document.body.textContent);
/** Back to the tab: what it lists is asked for again. */
const returnToTab = async () => {
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  for (let i = 0; i < 4; i++) await settle();
};

test("an account change found by a recovery under the library lists the new account's Projects", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  const who = { current: "one" };
  const app = await bootEmptyAs(who);
  await settle();
  const sessions = sessionRequests(app);
  const projects = toolCalls(app, "list_projects");
  // Bob signs in from another window; the library's next answer names him.
  who.current = "bob";
  await returnToTab();
  assert.ok(sessionRequests(app) > sessions, "the answer started a recovery");
  assert.ok(toolCalls(app, "list_projects") > projects, "Bob's Projects were asked for");
  assert.equal(projectsFailed(), false);
  assert.equal(waitingOnProjects(), false);
});

test("an account change found by a recovery under an open Page leaves the new account's Projects listed", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Roadmap");
  history.replaceState(null, "", `/p/${ROADMAP}`);
  const who = { current: "one" };
  const app = await bootEmptyAs(who);
  await settle();
  const projects = toolCalls(app, "list_projects");
  const goTo = () => click(document.querySelector("button.pages-trigger.document-switcher"));
  // Bob signs in from another window; Go to's walk names him.
  who.current = "bob";
  await goTo();
  for (let i = 0; i < 4; i++) await settle();
  if (!document.querySelector('.picker-index a[href="/"]')) await goTo();
  await click(document.querySelector('.picker-index a[href="/"]'));
  await settle();
  assert.ok(markup(".library-view"), "Home shows");
  assert.equal(projectsFailed(), false, "no failure for Projects nobody asked for");
  assert.equal(waitingOnProjects(), false);
  assert.equal(
    toolCalls(app, "list_projects"),
    projects + 2,
    "the recovery asks for Bob, and Home asks as it shows",
  );
});

test("Projects that keep naming someone else after an account change stop at the cap", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  const who = { current: "one" };
  const app = await bootEmptyAs(who, () => (who.current === "one" ? "one" : "carol"));
  await settle();
  const projects = toolCalls(app, "list_projects");
  who.current = "bob";
  await returnToTab();
  const asked = toolCalls(app, "list_projects");
  // Bob's first screen asks, then each check does.
  assert.ok(asked - projects <= 2 + RECOVERY_RERUNS, `${asked - projects} asks`);
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(toolCalls(app, "list_projects"), asked, "and then it stops");
  assert.equal(projectsFailed(), true, "Try again is what is left");
});

/** View transitions as the browser runs them: the update waits for a frame,
 * which the test takes. */
function viewTransitions(t) {
  const views = [];
  document.startViewTransition = (update) => {
    const view = { released: false, frame: null };
    let ran = null;
    view.frame = () => act(async () => void (ran ??= update().then(() => (view.released = true))));
    views.push(view);
    return {
      skipTransition: () => queueMicrotask(() => (ran ??= update())),
      ready: Promise.resolve(),
      finished: Promise.resolve(),
    };
  };
  t.after(() => delete document.startViewTransition);
  return views;
}

test("opening a Page keeps the library until it is pictured, then holds it for the preview", async (t) => {
  cleanUp(t);
  t.mock.method(localCatalog, "list", async () => []);
  history.replaceState(null, "", "/");
  globalThis.__openPage = () => new Promise(() => {});
  const answer = deferredAnswer();
  await boot(signedIn, previewCatalog, { connect: () => answer.promise });
  await settle();
  const views = viewTransitions(t);
  await click(pageLinks().find((link) => linkTitle(link) === "Private plan"));
  assert.equal(views.length, 1);
  assert.equal(location.pathname, "/", "nothing moves before the picture");
  assert.ok(document.querySelector(".library-view"));
  await views[0].frame();
  assert.equal(shownPagePath(), `/p/${PREVIEW_PAGE}`);
  assert.equal(views[0].released, false, "the picture covers the bare wait");
  answer.resolve(previewAnswer("one"));
  await settle();
  assert.equal(showing(), true);
  assert.equal(views[0].released, true, "the preview draws, so the picture goes");
});

test("a refused open ends the hold on its own screen, and Back ends it on the library", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", "/");
  let refuse;
  globalThis.__openPage = () => new Promise((_, reject) => (refuse = reject));
  await boot(signedIn, previewCatalog);
  await settle();
  const views = viewTransitions(t);
  const row = () => pageLinks().find((link) => linkTitle(link) === "Private plan");
  await click(row());
  await views[0].frame();
  assert.ok(await until(() => refuse));
  assert.equal(views[0].released, false);
  await act(async () =>
    refuse(Object.assign(new Error("No access"), { status: 403, code: "access_denied" })),
  );
  assert.ok(await until(() => views[0].released));
  assert.equal(document.querySelector("main.session-gate"), null);

  await act(async () => {
    history.pushState(null, "", "/");
    window.dispatchEvent(new window.PopStateEvent("popstate"));
  });
  await settle();
  await click(row());
  await views[1].frame();
  assert.equal(shownPagePath(), `/p/${PREVIEW_PAGE}`);
  await act(async () => {
    history.pushState(null, "", "/");
    window.dispatchEvent(new window.PopStateEvent("popstate"));
  });
  await settle();
  assert.equal(views[1].released, true);
  assert.ok(document.querySelector(".library-view"));
  assert.equal(document.documentElement.hasAttribute("aria-busy"), false);
});

test("a link in the loading preview opens its Page in place", async (t) => {
  t.after(() => delete globalThis.__openPage);
  const answer = deferredAnswer();
  await bootPreview({ current: "one" }, answer);
  const response = await previewAnswer("one").json();
  response.preview.blocks[0].content = [
    ["p", {}, ["a", { href: `/p/${ROADMAP}?thread=t1` }, "Next"]],
  ];
  answer.resolve(Response.json(response));
  await settle();
  const link = document.querySelector(".page-preview a");
  const event = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => void link.dispatchEvent(event));
  await settle();
  assert.equal(event.defaultPrevented, true, "no document load");
  assert.equal(`${location.pathname}${location.search}`, `/p/${ROADMAP}?thread=t1`);
});

test("a slow open draws the session check's mark over its status", async (t) => {
  cleanUp(t);
  history.replaceState(null, "", `/p/${PREVIEW_PAGE}`);
  globalThis.__openPage = () => new Promise(() => {});
  await boot(signedIn, catalog);
  await settle();
  const screen = document.querySelector("main.session-gate");
  assert.equal(screen?.querySelector('[role="status"]')?.textContent, "Opening…");
  assert.ok(screen.querySelector(".session-gate-emblem[aria-hidden] .session-cursors svg"));
});

test("Back within an open Project, and links to its own views, keep its session", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  windowEvents(t);
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    return fakeSession(id, "one", "Launch");
  };
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  const app = await boot(signedIn, {
    ...catalog,
    read_page: { page_id: ROADMAP, kind: "project", project_id: PROJECT, breadcrumbs: [] },
    get_project: { project_id: PROJECT, document_id: ROADMAP, role: "owner" },
  });
  assert.ok(await until(() => pageAction("Copy link")));
  await settle();
  const heard = [];
  const listen = (event) => heard.push(`${event.type} ${location.search}`);
  for (const type of ["popstate", FOCUS_LINK_EVENT]) {
    window.addEventListener(type, listen);
    t.after(() => window.removeEventListener(type, listen));
  }
  const listed = app.requests.length;
  const link = document.createElement("a");
  link.href = `/project/${PROJECT}?view=sales#goals`;
  document.body.append(link);
  t.after(() => link.remove());
  await click(link);
  await settle();
  assert.equal(location.search, "?doc=1&view=sales");
  assert.equal(location.hash, "#goals");
  // The shell's Back handling and HeadingScroll both run on popstate alone.
  assert.deepEqual(heard, [`${FOCUS_LINK_EVENT} ?doc=1&view=sales`]);
  assert.equal(app.requests.length, listed, "the shell doesn't follow its own address again");
  await act(async () => history.back());
  await settle();
  assert.equal(location.search, "?doc=1");
  assert.deepEqual(opened, [ROADMAP]);
});

const popTo = (path) =>
  act(async () => {
    history.pushState(null, "", path);
    window.dispatchEvent(new window.PopStateEvent("popstate"));
  });
/** Follow a link to `href` from the open screen. */
const followHref = async (t, href) => {
  const link = document.createElement("a");
  link.href = href;
  document.body.append(link);
  t.after(() => link.remove());
  await click(link);
};
/** The shell's own events have to be the document's kind. */
const windowEvents = (t) => {
  const { Event } = globalThis;
  globalThis.Event = window.Event;
  t.after(() => (globalThis.Event = Event));
};

for (const [name, move] of [
  ["Back", () => popTo(`/p/${PLAN}#h1`)],
  ["a heading link", (t) => followHref(t, "#h1")],
  ["a thread link", (t) => followHref(t, `/p/${PLAN}?thread=t1`)],
])
  test(`${name} within the Page calls off an open still waiting for its picture`, async (t) => {
    cleanUp(t);
    windowEvents(t);
    globalThis.__editor = editorSurface;
    const opened = [];
    globalThis.__openPage = async (id) => {
      opened.push(id);
      return fakeSession(id, "one", "Plan");
    };
    history.replaceState(null, "", `/p/${PLAN}#h2`);
    await boot(signedIn, {
      ...catalog,
      read_page: { page_id: PLAN, kind: "page", breadcrumbs: [] },
    });
    assert.ok(await until(() => pageAction("Copy link")));
    const views = viewTransitions(t);
    await followHref(t, `/p/${ROADMAP}`);
    assert.equal(views.length, 1);
    await move(t);
    const shown = location.href;
    await views[0].frame();
    await settle();
    assert.equal(location.href, shown);
    assert.equal(readPageRoute(shown).pageId, PLAN);
    assert.deepEqual(opened, [PLAN]);
    assert.equal(document.documentElement.hasAttribute("aria-busy"), false);
  });

test("Restore replaces the trashed session at once, so going Home can't drop it", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const left = [];
  let opens = 0;
  globalThis.__openPage = (id) => {
    if (++opens > 1) return new Promise(() => {});
    const session = fakeSession(id, "one", "Plan");
    const { leave } = session;
    return Promise.resolve(
      Object.assign(session, {
        canRestore: true,
        leave: () => (left.push("leave"), leave()),
        restore: () => (left.push("restore"), leave()),
      }),
    );
  };
  history.replaceState(null, "", `/p/${PLAN}`);
  await boot(signedIn, {
    ...catalog,
    read_page: { page_id: PLAN, kind: "page", breadcrumbs: [] },
    restore_page: { page_id: PLAN, applied: true },
  });
  const restore = await until(() => pageAction("Restore from Trash"));
  assert.ok(restore);
  const views = viewTransitions(t);
  await click(restore);
  assert.ok(await until(() => opens === 2));
  assert.equal(views.length, 0, "the same Page isn't a screen to hold");
  await popTo("/");
  await settle();
  assert.deepEqual(left, ["restore"]);
  assert.ok(document.querySelector(".library-view"));
});

test("Back to a Project just as another Page installs opens the Project", async (t) => {
  cleanUp(t);
  globalThis.__editor = editorSurface;
  const opened = [];
  globalThis.__openPage = async (id) => {
    opened.push(id);
    const session = fakeSession(id, "one", id === ROADMAP ? "Launch" : "Plan");
    if (id !== PLAN) return session;
    // The shell subscribes while it installs, before its render commits.
    const { subscribe } = session;
    session.subscribe = (listener) => {
      session.subscribe = subscribe;
      history.pushState(null, "", `/project/${PROJECT}?doc=1`);
      window.dispatchEvent(new window.PopStateEvent("popstate"));
      return subscribe(listener);
    };
    return session;
  };
  history.replaceState(null, "", `/project/${PROJECT}?doc=1`);
  await boot(signedIn, {
    ...catalog,
    read_page: ({ page_id }) =>
      page_id === ROADMAP
        ? { page_id, kind: "project", project_id: PROJECT, breadcrumbs: [] }
        : { page_id, kind: "page", breadcrumbs: [] },
    get_project: { project_id: PROJECT, document_id: ROADMAP, role: "owner" },
  });
  assert.ok(await until(() => pageAction("Copy link")));
  await settle();
  await popTo(`/p/${PLAN}`);
  await until(() => opened.length === 3);
  await settle();
  assert.deepEqual(opened, [ROADMAP, PLAN, ROADMAP]);
  assert.equal(document.querySelector(".document-print-title")?.textContent, "Launch");
});

test("every link followed within the open Page tells its overlays", async (t) => {
  cleanUp(t);
  windowEvents(t);
  globalThis.__editor = editorSurface;
  globalThis.__openPage = async (id) => fakeSession(id, "one", "Plan");
  history.replaceState(null, "", `/p/${PLAN}`);
  await boot(signedIn, {
    ...catalog,
    read_page: { page_id: PLAN, kind: "page", breadcrumbs: [] },
  });
  assert.ok(await until(() => pageAction("Copy link")));
  await settle();
  const heard = [];
  const listen = () => heard.push(`${location.search}${location.hash}`);
  window.addEventListener(FOCUS_LINK_EVENT, listen);
  t.after(() => window.removeEventListener(FOCUS_LINK_EVENT, listen));
  // A maximized table's own entry.
  history.pushState({ pageId: PLAN, [EXPANDED_STATE_KEY]: true }, "", location.href);
  await followHref(t, "#goals");
  assert.equal(EXPANDED_STATE_KEY in history.state, false, "the heading's entry is no overlay's");
  await followHref(t, `/p/${PLAN}?thread=t1`);
  assert.deepEqual(heard, ["#goals", "?thread=t1"]);
  await popTo(`/p/${PLAN}`);
  assert.equal(heard.length, 2, "Back is a popstate, which overlays hear themselves");
});
