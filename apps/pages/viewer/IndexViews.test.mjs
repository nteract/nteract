// The Pages library (/ and /pages) and /projects mounted in jsdom under
// StrictMode, with list_pages and list_projects answered by a fake tool.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { PAGE_CARDS_GATHER_MS } from "./page-cards.ts";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/pages",
  pretendToBeVisual: true,
});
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
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
dom.window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
dom.window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
// jsdom can't follow a link. Modified clicks reach here only after React's
// handlers have left them alone, so stopping them here keeps that check real.
document.addEventListener("click", (event) => event.preventDefault());
const bundle = await build({
  stdin: {
    contents:
      'export * from "./IndexViews.tsx"; export * from "./ProjectsIndex.tsx"; export * from "./Library.tsx"; export { SubPages } from "./SubPages.tsx"; export * from "./Inbox.tsx"; export * as bodySearchChunk from "./body-search-chunk.ts"; export { ChoiceMenu } from "./ChoiceMenu.tsx"; export { SortSwitch } from "./LibraryList.tsx"; export { PageRail } from "./PageRail.tsx";',
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    loader: "js",
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  tsconfig: fileURLToPath(new URL("../tsconfig.runtime.json", import.meta.url)),
  // The inbox draws the Comments panel's rows; their styles don't matter here.
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "test-component",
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
        // The Get started screen's preview loads the editor chunk
        // (page-editor.ts) behind an empty library; these tests never draw it.
        build.onResolve({ filter: /\/page-editor\.ts$/ }, () => ({
          path: "page-editor",
          namespace: "page-editor-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "page-editor-stub" }, () => ({
          contents:
            "export function drawStarterPreview() { throw new Error('not drawn in tests'); }",
        }));
        build.onResolve({ filter: /^[^./]/ }, ({ path, resolveDir }) => {
          if (
            path.startsWith("@/") ||
            path.startsWith("@radix-ui/") ||
            path === "class-variance-authority" ||
            path === "clsx" ||
            path === "tailwind-merge"
          )
            return;
          return {
            path: pathToFileURL(
              createRequire(
                resolveDir ? pathToFileURL(resolveDir + "/package.json") : import.meta.url,
              ).resolve(path),
            ).href,
            external: true,
          };
        });
      },
    },
  ],
});
const {
  InboxLink,
  Library,
  ProjectsIndex,
  SubPages,
  Inbox,
  INBOX_EMPTY,
  INBOX_CHANGED_MESSAGE,
  unlistedMessage,
  bodySearchChunk,
  ChoiceMenu,
  SortSwitch,
  PageRail,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act, StrictMode } = await import("react");
const { ListingCache } = await import("./listing-cache.ts");
const { VirtualTimeScheduler } = await import("rxjs");
const { CLOCK_PERIOD_MS, Clock } = await import("./clock.ts");
const { createRoot } = await import("react-dom/client");

const id = (n) => `1a160b47-6df1-4983-81eb-${String(n).padStart(12, "0")}`;
const projectId = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000 - 60 * 1000).toISOString();
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

// Most tests here read the list's rows and columns. The display tests set
// their own mode; the grid is what a browser with nothing stored sees.
beforeEach(() => window.localStorage.setItem("nteract.pages.view", "list"));

const mountedRoots = new Set();
afterEach(async () => {
  for (const unmount of Array.from(mountedRoots)) await unmount();
});

async function mount(element) {
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    mountedRoots.delete(unmount);
    await act(() => root.unmount());
  };
  mountedRoots.add(unmount);
  await act(() => root.render(createElement(StrictMode, null, element)));
  await settle();
  return {
    host,
    rerender: (next) => act(() => root.render(createElement(StrictMode, null, next))),
    unmount,
  };
}
const click = (element, init = {}) =>
  act(() => {
    element.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }),
    );
  });
const text = (host, selector) =>
  [...host.querySelectorAll(selector)].map((node) => node.textContent);

const prjNotes = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
const PROJECTS = [
  { project_id: projectId, title: "Launch" },
  { project_id: prjNotes, title: "Notes" },
];
const button = (host, name) =>
  [...host.querySelectorAll("button")].find(
    (element) => element.textContent === name || element.getAttribute("aria-label") === name,
  );
const menuButton = (host, label) =>
  host.querySelector(`button[aria-haspopup="menu"][aria-label^="${label}: "]`);
const menuItems = (host) => [...host.querySelectorAll('[role="menuitemradio"]')];
const menuItem = (host, label) =>
  menuItems(host).find((item) => item.querySelector(".library-menu-label").textContent === label);
/** Sort's two segments. */
const sortButtons = (host) => [
  ...host.querySelectorAll('.library-sort-switch[role="group"][aria-label="Sort"] button'),
];
/** Shared with you's two segments: By person and By date. */
const DISPLAY_KEY = "nteract.pages.view";
const arrangeButtons = (host) => [
  ...host.querySelectorAll('.library-sort-switch[role="group"][aria-label="Arrange"] button'),
];
/** A matchMedia for a window `width` px wide, answering each max-width query. */
const mediaAt = (width) => (query) => ({
  matches: width <= Number(/max-width: (\d+)px/.exec(query)[1]),
  addEventListener() {},
  removeEventListener() {},
});
/** Chooses a Sort segment, or an item of the menu named `label`. */
async function pick(host, label, choice) {
  if (label === "Sort") {
    await click(sortButtons(host).find((button) => button.textContent === choice));
  } else {
    await click(menuButton(host, label));
    await click(menuItem(host, choice));
  }
  await settle();
}
/** A list's head: its name, the note beside it, and whether it has New Page. */
const head = (host) => {
  const heading = host.querySelector(".library-list-heading");
  const note = heading?.querySelector(".library-list-note")?.textContent ?? null;
  return {
    // The heading's own text: a Project's folder icon and the note are not it.
    title: [...(heading?.querySelector("h1").childNodes ?? [])]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent)
      .join("")
      .trim(),
    note,
    create: [...(heading?.querySelectorAll("button") ?? [])].some(
      (element) => element.textContent.trim() === "New Page",
    ),
    home: host.querySelector("a.index-back-link")?.getAttribute("href") ?? null,
  };
};
const groupButton = (host, label) =>
  [...host.querySelectorAll('[role="group"][aria-label="Group by"] button')].find(
    (element) => element.textContent === label,
  );
const key = (target, init) =>
  act(() => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );
  });
const frame = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const setInput = (input, value) =>
  act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(
      input,
      value,
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
const submitSearch = (host) =>
  act(() =>
    host
      .querySelector("form[role=search]")
      .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
  );
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
/** `answer()` a task later, as a network reply lands: inside the act()
 * that settle() opens, not between a render and the next await. */
const later = (answer) => new Promise((resolve) => setTimeout(resolve, 0)).then(answer);
/** search_pages where the deployment has no body search. */
const noBodySearch = () =>
  later(() => {
    throw Object.assign(Error("Body-text search is not available here."), {
      status: 404,
      code: "search_unavailable",
    });
  });
const libraryProps = (overrides) => ({
  view: {},
  // The account search_pages answers for in these tests (bodyAnswer).
  principal: "user:alice",
  // Non-ticking clock by default so a mounted Library never leaves a ref'd
  // 60s setInterval alive in Node if an assertion throws before unmount.
  clock: stoppedClock(),
  // Each mount's own memory of search_pages, as a fresh tab has.
  searchMemory: new Map(),
  // The body-search chunk, already resolved: its import never waits on the
  // module loader.
  loadBodySearch: () => Promise.resolve(bodySearchChunk),
  projects: [],
  onNavigate: () => {},
  onViewChange: () => {},
  onOpen: () => {},
  onOpenTable: () => {},
  onCreate: () => {},
  onTrash: () => {},
  onWarm: () => {},
  onError: () => {},
  onRetry: (retry) => retry(),
  ...overrides,
});

// Noon local time, so the date groups below never straddle midnight.
const NOW = new Date(2026, 10, 3, 12, 0).getTime();
const HOUR = 60 * 60 * 1000;
const ago = (ms) => new Date(NOW - ms).toISOString();
/** A clock that reads `now` on connect without starting a ref'd timer. */
const stoppedClock = (now = Date.now) => {
  const scheduler = new VirtualTimeScheduler();
  scheduler.maxFrames = 0;
  return new Clock({ now, scheduler });
};
/** A fixed clock for date groups and Last activity labels. */
const fixedClock = () => stoppedClock(() => NOW);
const CATALOG = [
  { page_id: id(1), title: "Roadmap", project_id: projectId, updated_at: ago(HOUR) },
  { page_id: id(2), title: "Their plan", shared: true, updated_at: ago(26 * HOUR) },
  { page_id: id(3), title: "Loose notes", updated_at: ago(3 * 24 * HOUR) },
  { page_id: id(4), title: "Launch", project_id: projectId, updated_at: ago(2 * HOUR) },
  {
    page_id: id(5),
    title: "Archive",
    project_id: prjNotes,
    updated_at: new Date(2026, 8, 2, 12).toISOString(),
  },
];
/** list_pages over CATALOG: access, project_id, query and sort, as the
 * server applies them. Records each call's arguments. */
function catalogTool(calls = [], pages = CATALOG) {
  return async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    calls.push(args);
    let listed = pages.filter(
      (page) =>
        (!args.access || (args.access === "shared") === (page.shared === true)) &&
        (!args.project_id || (page.project_id === args.project_id && !page.shared)) &&
        (!args.query || page.title.toLowerCase().includes(args.query.toLowerCase())),
    );
    if (args.sort === "title") listed = [...listed].sort((a, b) => a.title.localeCompare(b.title));
    return { pages: listed, next_cursor: null };
  };
}

test("the library lists every Page with Project labels, opens rows and Projects separately, and loads more", async () => {
  const calls = [];
  const tool = async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    calls.push([name, args]);
    if (args.cursor === "next")
      return {
        pages: [
          { page_id: id(2), title: "Old" },
          { page_id: id(3), title: "Older" },
        ],
      };
    if (args.query === "road")
      return { pages: [{ page_id: id(1), title: "Roadmap", project_id: projectId }] };
    if (args.query) return { pages: [], next_cursor: null };
    return {
      pages: [
        {
          page_id: id(1),
          title: "Roadmap",
          project_id: projectId,
          parent_id: null,
          updated_at: twoDaysAgo,
        },
        { page_id: id(2), title: "", shared: true, updated_at: "not a time" },
      ],
      next_cursor: "next",
    };
  };
  const events = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool,
        projects: [{ project_id: projectId, title: "Launch" }],
        onNavigate: (kind) => events.push(["navigate", kind]),
        onViewChange: (view, how) => events.push(["view", view, how]),
        onOpen: (pageId, link) => events.push(["open", pageId, link?.slug]),
        onWarm: () => events.push(["warm"]),
        onError: (message) => events.push(["error", message]),
      }),
    ),
  );
  const { host } = app;
  assert.deepEqual(
    head(host),
    { title: "All Pages", note: null, create: true, home: "/" },
    "no count while more Pages wait behind Load more",
  );
  assert.deepEqual(text(host, ".index-columns span"), ["Name", "Source", "Last activity"]);
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap", "Untitled"]);
  assert.ok(
    host.querySelector('ul.index-page-list[aria-label="Previous 7 days"]'),
    "default view groups by date",
  );
  assert.ok(host.querySelector('ul.index-page-list[aria-label="No date"]'));
  assert.deepEqual(
    [...host.querySelectorAll(".index-row-link")].map((link) => link.getAttribute("href")),
    // A row links with its title's slug; an untitled one has none.
    [`/p/${id(1)}/Roadmap`, `/p/${id(2)}`],
  );
  const label = host.querySelector(".index-row-project");
  assert.equal(label.getAttribute("href"), `/?project=${projectId}`);
  assert.equal(label.getAttribute("aria-label"), "Project Launch");
  assert.deepEqual(text(host, ".index-row-shared"), ["Shared"]);
  const updated = host.querySelector(".index-cell-updated time");
  assert.equal(updated.getAttribute("dateTime"), twoDaysAgo);
  assert.equal(updated.getAttribute("title"), null, "the row link covers the cell, so no tooltip");
  assert.deepEqual(text(host, ".index-cell-updated [aria-hidden=true]"), ["2d", "—"]);
  const spoken = text(host, ".index-cell-updated .sr-only");
  assert.match(spoken[0], /^Last active .+, .*2\d{3}/, "screen readers hear the age and full time");
  assert.equal(spoken[1], "Last active unknown");
  assert.equal(host.querySelectorAll(".index-cell-updated time").length, 1, "no time, no <time>");
  assert.equal(host.querySelector(".index-nav"), null, "no floating Pages/Projects pill nav");
  assert.deepEqual(calls[0], ["list_pages", { limit: 50 }]);
  assert.ok(host.querySelector('[role="group"][aria-label="Display"]'), "the display toggle shows");

  const row = host.querySelector(".index-row-link");
  act(() => row.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  await click(row);
  await click(row, { metaKey: true });
  assert.equal(host.querySelector(".index-row-action"), null, "no row copy-link button");
  assert.deepEqual(
    events.filter(([kind]) => kind !== "view"),
    [["warm"], ["open", id(1), "Roadmap"]],
    "a modified click stays with the browser",
  );

  await click(button(host, "Load more Pages"));
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap", "Untitled", "Older"]);
  assert.equal(calls.at(-1)[1].cursor, "next");
  assert.equal(
    [...host.querySelectorAll("button")].some((b) => b.textContent.startsWith("Load more")),
    false,
  );

  const input = host.querySelector('input[type="search"]');
  assert.equal(input.getAttribute("aria-label"), "Search Pages");
  await setInput(input, "road");
  await submitSearch(host);
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap"]);
  const views = events.filter(([kind]) => kind === "view");
  assert.equal(views.at(-1)[1].query, "road");
  assert.deepEqual(views.at(-1)[2], { replace: true }, "a search replaces the history entry");
  await setInput(input, "zzz");
  await submitSearch(host);
  await settle();
  assert.equal(host.querySelector(".index-list"), null);
  assert.match(host.textContent, /No Pages match “zzz”\./);
  await app.unmount();
});

test("each view lists its own Pages under its own head, with no tabs or Project chits", async () => {
  const calls = [];
  const views = [];
  const homes = [];
  const props = libraryProps({
    tool: catalogTool(calls),
    projects: PROJECTS,
    clock: fixedClock(),
    onHome: () => homes.push("home"),
    onViewChange: (view, how) => views.push([view, how]),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.equal(host.querySelector('[role="group"][aria-label="Show"]'), null, "no tab row");
  assert.equal(host.querySelector(".library-tab"), null);
  assert.equal(host.querySelector(".project-filter-bar"), null, "no Project chit bar");
  assert.equal(host.querySelector("nav.home-lists"), null, "a list links only back to Home");
  assert.deepEqual(head(host), { title: "All Pages", note: "5 Pages", create: true, home: "/" });
  assert.equal(host.querySelector("a.index-back-link").textContent.trim(), "Home");
  await click(host.querySelector("a.index-back-link"));
  assert.deepEqual(homes, ["home"]);
  assert.equal(text(host, ".index-row-link").length, 5);
  assert.ok(groupButton(host, "By Project"));
  // Under a shell whose header has the New menu, the head makes no Page.
  await app.rerender(createElement(Library, { ...props, headerCreate: true }));
  assert.equal(head(host).create, false);
  await app.rerender(createElement(Library, props));
  assert.equal(head(host).create, true);

  await app.rerender(createElement(Library, { ...props, view: { access: "shared" } }));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50, access: "shared" });
  assert.deepEqual(text(host, ".index-row-link"), ["Their plan"]);
  assert.deepEqual(head(host), {
    title: "Shared with you",
    note: "1 Page · 1 person",
    create: false,
    home: "/",
  });
  // Shared with you shows by person or by date: no grouping menu and no sort.
  assert.equal(host.querySelector('[role="group"][aria-label="Group by"]'), null);
  assert.equal(sortButtons(host).length, 0);
  assert.deepEqual(
    arrangeButtons(host).map((element) => [element.textContent, element.ariaPressed]),
    [
      ["By person", "true"],
      ["By date", "false"],
    ],
  );
  assert.ok(button(host, "Grid view"));
  assert.deepEqual(text(host, ".library-group-label"), ["Someone"]);

  // The address can still ask for Project groups; the shared list has none.
  await app.rerender(
    createElement(Library, { ...props, view: { access: "shared", group: "project" } }),
  );
  await settle();
  assert.deepEqual(text(host, ".library-group-label"), ["Someone"], "never by Project");
  assert.deepEqual(text(host, ".index-row-link"), ["Their plan"]);

  // No screen lists only the account's own Pages; the address still can.
  await app.rerender(createElement(Library, { ...props, view: { access: "owned" } }));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50, access: "owned" });
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap", "Launch", "Loose notes", "Archive"]);
  assert.deepEqual(head(host), { title: "Your Pages", note: "4 Pages", create: true, home: "/" });

  await app.rerender(createElement(Library, { ...props, view: {} }));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50 });
  assert.deepEqual(views, [], "a view the address gave reports nothing back");
  await app.unmount();
});

const RIN = { key: "k-rin", name: "Rin Okafor", picture: "https://avatars.example/rin.png" };
const SOL = { key: "k-sol", name: "Sol Marek" };
const SHARED = [
  {
    page_id: id(21),
    title: "Zebra census",
    shared: true,
    owner: SOL,
    role: "editor",
    updated_at: ago(HOUR),
  },
  {
    page_id: id(22),
    title: "Budget",
    shared: true,
    owner: RIN,
    role: "viewer",
    updated_at: ago(2 * HOUR),
  },
  {
    page_id: id(23),
    title: "Atlas",
    shared: true,
    owner: SOL,
    role: "commenter",
    updated_at: ago(30 * HOUR),
  },
  { page_id: id(24), title: "Orphan", shared: true, role: "viewer", updated_at: ago(40 * HOUR) },
  {
    page_id: id(25),
    title: "Minutes",
    shared: true,
    owner: RIN,
    role: "viewer",
    updated_at: ago(50 * HOUR),
  },
];

test("Shared with you groups Pages by owner, with their picture, a count and each Page's access", async () => {
  const calls = [];
  const opened = [];
  const views = [];
  const props = libraryProps({
    tool: catalogTool(calls, SHARED),
    clock: fixedClock(),
    view: { access: "shared" },
    onOpen: (pageId) => opened.push(pageId),
    onViewChange: (view) => views.push(view.group),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  const groups = () =>
    [...host.querySelectorAll(".library-group")].map((group) => [
      group.querySelector(".library-group-label").textContent,
      group.querySelector(".library-owner-count").textContent,
      [...group.querySelectorAll(".index-row-link")].map((node) => node.textContent),
    ]);
  assert.deepEqual(head(host), {
    title: "Shared with you",
    note: "5 Pages · 3 people",
    create: false,
    home: "/",
  });
  // Owners by their most recently changed Page; the unnamed last.
  assert.deepEqual(groups(), [
    ["Sol Marek", "shared 2 Pages", ["Zebra census", "Atlas"]],
    ["Rin Okafor", "shared 2 Pages", ["Budget", "Minutes"]],
    ["Someone", "shared 1 Page", ["Orphan"]],
  ]);
  const [sol, rin, other] = host.querySelectorAll(".library-group-heading");
  for (const heading of [sol, rin, other]) assert.equal(heading.dataset.accent, "owner");
  // A picture when the host sent one, initials when it didn't, "?" for the unnamed.
  const picture = rin.querySelector("img.library-owner-avatar");
  assert.equal(picture.getAttribute("src"), RIN.picture);
  assert.equal(picture.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(picture.getAttribute("alt"), "");
  assert.equal(sol.querySelector(".library-owner-initials").textContent, "SM");
  assert.equal(sol.querySelector("img"), null);
  assert.equal(other.querySelector(".library-owner-initials").textContent, "?");
  // Each group is a named region whose list carries the owner's name.
  const region = host.querySelector(".library-group");
  assert.equal(
    host.ownerDocument.getElementById(region.getAttribute("aria-labelledby")).textContent,
    "Sol Marek",
  );
  assert.equal(region.querySelector("ul").getAttribute("aria-label"), "Sol Marek");

  // The list's third column is each Page's access, not where it came from.
  assert.deepEqual(text(host, ".index-columns span"), ["Name", "Access", "Last activity"]);
  assert.deepEqual(text(host, ".index-cell-source"), [
    "Can edit",
    "Can comment",
    "Can view",
    "Can view",
    "Can view",
  ]);
  // The same words sit beside each time, for the phone's two columns.
  assert.deepEqual(
    text(host, ".index-cell-updated .index-row-access"),
    text(host, ".index-cell-source"),
  );
  await click(host.querySelector(".index-row-link"));
  assert.deepEqual(opened, [id(21)]);

  // A picture that fails to load falls back to initials.
  await act(() => picture.dispatchEvent(new window.Event("error")));
  assert.equal(rin.querySelector("img"), null);
  assert.equal(rin.querySelector(".library-owner-initials").textContent, "RO");

  // A group folds to its heading and keeps its count.
  await click(sol.querySelector(".library-group-toggle"));
  assert.deepEqual(groups()[0], ["Sol Marek", "shared 2 Pages", []]);
  assert.equal(host.querySelector(".library-group-toggle").getAttribute("aria-expanded"), "false");
  await click(host.querySelector(".library-group-toggle"));
  assert.equal(groups()[0][2].length, 2);

  // By date: one list, newest change first, with no request of its own. The
  // address keeps the choice as `group=none`.
  const asked = calls.length;
  await click(arrangeButtons(host)[1]);
  await settle();
  assert.equal(calls.length, asked);
  assert.deepEqual(views, [null]);
  assert.equal(host.querySelector(".library-group"), null);
  assert.deepEqual(text(host, ".index-row-link"), [
    "Zebra census",
    "Budget",
    "Atlas",
    "Orphan",
    "Minutes",
  ]);
  assert.equal(head(host).note, "5 Pages · 3 people");
  assert.equal(arrangeButtons(host)[1].ariaPressed, "true");
  // By date as a grid is the plain grid, each card with its access.
  await click(button(host, "Grid view"));
  await settle();
  assert.equal(host.querySelector(".person-table"), null);
  assert.deepEqual(text(host, ".index-card-access"), [
    "Can edit",
    "Can view",
    "Can comment",
    "Can view",
    "Can view",
  ]);
  await click(arrangeButtons(host)[0]);
  await settle();
  assert.deepEqual(views, [null, "date"]);

  // By person as a grid: a table for each person.
  const tables = () =>
    [...host.querySelectorAll(".person-table")].map((table) => [
      table.querySelector("h2").textContent,
      table.querySelector(".person-count").textContent,
      table.querySelector(".person-newest").textContent,
      [...table.querySelectorAll(".person-card")].map((card) => [
        card.querySelector(".person-card-title").textContent,
        card.querySelector(".person-card-meta span").textContent,
      ]),
    ]);
  assert.deepEqual(tables(), [
    [
      "Sol Marek",
      "shared 2 Pages with you",
      "Newest change 1 hour ago",
      [
        ["Zebra census", "Can edit"],
        ["Atlas", "Can comment"],
      ],
    ],
    [
      "Rin Okafor",
      "shared 2 Pages with you",
      "Newest change 2 hours ago",
      [
        ["Budget", "Can view"],
        ["Minutes", "Can view"],
      ],
    ],
    ["Someone", "shared 1 Page with you", "Newest change 1 day ago", [["Orphan", "Can view"]]],
  ]);
  assert.equal(host.querySelector(".library-group-toggle"), null, "a table doesn't fold away");
  assert.equal(host.querySelector(".person-more"), null, "short tables show whole");
  const [solTable, , someone] = host.querySelectorAll(".person-table");
  assert.equal(
    host.ownerDocument.getElementById(solTable.getAttribute("aria-labelledby")).textContent,
    "Sol Marek",
  );
  assert.equal(solTable.querySelector("ul").getAttribute("aria-label"), "Pages from Sol Marek");
  assert.equal(solTable.querySelector(".person-initials").textContent, "SM");
  assert.match(solTable.querySelector(".person-initials").dataset.accent, /^[1-6]$/);
  // The unnamed: "Someone" and a neutral avatar, and nothing that names them.
  assert.equal(someone.querySelector(".person-initials").textContent, "?");
  assert.equal(someone.querySelector(".person-initials").dataset.accent, undefined);
  assert.doesNotMatch(someone.querySelector(".person-head").textContent, /@|:/);
  await click(solTable.querySelector("a.person-card-link"));
  assert.deepEqual(opened, [id(21), id(21)]);
  await app.unmount();
});

test("a long table shows two rows of cards, then a button that opens the rest in place", async () => {
  const many = Array.from({ length: 11 }, (_, index) => ({
    page_id: id(40 + index),
    title: `Report ${index + 1}`,
    shared: true,
    owner: SOL,
    role: "viewer",
    updated_at: ago((index + 1) * HOUR),
  }));
  const storage = window.localStorage;
  storage.setItem(DISPLAY_KEY, "grid");
  const matchMedia = globalThis.matchMedia;
  try {
    for (const [width, shown, label] of [
      [1280, 8, "Show all 11 from Sol"],
      [820, 6, "Show all 11 from Sol"],
      [390, 3, "Show 8 more from Sol"],
    ]) {
      globalThis.matchMedia = mediaAt(width);
      const app = await mount(
        createElement(
          Library,
          libraryProps({
            tool: catalogTool([], [...many, SHARED[1]]),
            clock: fixedClock(),
            view: { access: "shared" },
          }),
        ),
      );
      const { host } = app;
      const [sol, rin] = host.querySelectorAll(".person-table");
      assert.equal(sol.querySelector(".person-count").textContent, "shared 11 Pages with you");
      assert.equal(sol.querySelectorAll(".person-card").length, shown);
      const more = sol.querySelector("button.person-more");
      assert.equal(more.textContent, label);
      assert.equal(more.type, "button");
      assert.equal(rin.querySelector(".person-more"), null);
      await click(more);
      await settle();
      const links = [...sol.querySelectorAll("a.person-card-link")];
      assert.equal(links.length, 11);
      assert.equal(sol.querySelector(".person-more"), null);
      // The first Page the button revealed takes the keyboard's place.
      assert.equal(host.ownerDocument.activeElement, links[shown]);
      assert.equal(rin.querySelectorAll(".person-card").length, 1, "other tables keep their fold");
      await app.unmount();
    }
  } finally {
    globalThis.matchMedia = matchMedia;
    storage.removeItem(DISPLAY_KEY);
  }
});

test("while more Pages are still to load, a person's count and the fold's button are floors", async () => {
  window.localStorage.setItem(DISPLAY_KEY, "grid");
  const matchMedia = globalThis.matchMedia;
  const many = Array.from({ length: 11 }, (_, index) => ({
    page_id: id(60 + index),
    title: `Report ${index + 1}`,
    shared: true,
    owner: SOL,
    role: "viewer",
    updated_at: ago((index + 1) * HOUR),
  }));
  try {
    for (const [width, label] of [
      [1280, "Show 3 more from Sol"],
      [390, "Show 8 more from Sol"],
    ]) {
      globalThis.matchMedia = mediaAt(width);
      const app = await mount(
        createElement(
          Library,
          libraryProps({
            tool: async () => ({ pages: [...many, SHARED[1]], next_cursor: "more" }),
            clock: fixedClock(),
            view: { access: "shared" },
          }),
        ),
      );
      assert.equal(head(app.host).note, null, "no total until every row has loaded");
      assert.deepEqual(text(app.host, ".person-count"), [
        "shared at least 11 Pages with you",
        "shared at least 1 Page with you",
      ]);
      // A phone hides the words around the count (library-list.css
      // .person-count-words); the floor is outside them, so it still shows
      // and is still read.
      for (const count of app.host.querySelectorAll(".person-count")) {
        const kept = [...count.childNodes]
          .filter((node) => !node.classList?.contains("person-count-words"))
          .map((node) => node.textContent)
          .join("");
        assert.match(kept, /^at least \d+ Pages?$/);
      }
      // "Show all 11" would call a floor the whole.
      assert.equal(app.host.querySelector("button.person-more").textContent, label);
      await app.unmount();
    }
  } finally {
    globalThis.matchMedia = matchMedia;
    window.localStorage.removeItem(DISPLAY_KEY);
  }
});

test("Shared with you never draws another list's rows under a person while its own load", async () => {
  for (const display of ["grid", "list"]) {
    window.localStorage.setItem(DISPLAY_KEY, display);
    const answer = deferred();
    const tool = async (name, args) => {
      if (name === "search_pages") return noBodySearch();
      if (args.access === "shared") return answer.promise;
      return { pages: CATALOG.filter((page) => !page.shared), next_cursor: null };
    };
    const props = libraryProps({ tool, projects: PROJECTS, clock: fixedClock() });
    const app = await mount(createElement(Library, props));
    const { host } = app;
    const rowsShown = () =>
      host.querySelectorAll(".library-results .index-card, .library-results .index-page-row")
        .length;
    const mine = rowsShown();
    assert.ok(mine > 1, "the account's own Pages show on All Pages");

    // Shared with you is asked for, and its answer is slow.
    await app.rerender(createElement(Library, { ...props, view: { access: "shared" } }));
    await settle();
    assert.equal(head(host).title, "Shared with you");
    assert.equal(host.querySelector(".person-table"), null, display);
    assert.equal(host.querySelector(".library-group"), null, display);
    assert.equal(rowsShown(), 0, display);
    assert.doesNotMatch(host.querySelector("main").textContent, /Someone|shared at least/);
    assert.ok(host.querySelector(".library-body .nb-skeleton"), "the skeleton stands in");

    await act(async () => {
      answer.resolve({ pages: SHARED, next_cursor: null });
      await answer.promise;
    });
    await settle();
    assert.equal(host.querySelector(".library-body .nb-skeleton"), null);
    assert.deepEqual(text(host, display === "grid" ? ".person-name" : ".library-group-label"), [
      "Sol Marek",
      "Rin Okafor",
      "Someone",
    ]);
    await app.unmount();
  }
  window.localStorage.removeItem(DISPLAY_KEY);
});

test("under a search a person's count is their matches, and claims nothing about sharing", async () => {
  // "Budget" is also a hit in the text, so it shows above and not in a table.
  const tool = async (name, args) => {
    if (name === "search_pages")
      return bodyAnswer([bodyHit(22, { title: "Budget", source: "shared" })]);
    return {
      pages: SHARED.filter((page) => !args.query || /[ub]/i.test(page.title)),
      next_cursor: null,
      principal: "user:alice",
    };
  };
  for (const display of ["grid", "list"]) {
    window.localStorage.setItem(DISPLAY_KEY, display);
    const app = await mount(
      createElement(
        Library,
        libraryProps({ tool, clock: fixedClock(), view: { access: "shared" } }),
      ),
    );
    const { host } = app;
    const counts = () => text(host, display === "grid" ? ".person-count" : ".library-owner-count");
    assert.deepEqual(
      counts(),
      display === "grid"
        ? ["shared 2 Pages with you", "shared 2 Pages with you", "shared 1 Page with you"]
        : ["shared 2 Pages", "shared 2 Pages", "shared 1 Page"],
    );
    await searchFor(host, "u");
    assert.deepEqual(text(host, ".library-text-title"), ["Budget"]);
    // Rin shared two Pages; one matches and is not already shown above.
    assert.deepEqual(counts(), ["1 match", "1 match"]);
    assert.doesNotMatch(counts().join(" "), /shared|with you/);
    if (display === "grid") {
      // The names sit a level under "In titles".
      assert.equal(host.querySelector(".library-titles-heading").tagName, "H2");
      assert.deepEqual(
        [...host.querySelectorAll(".person-name")].map((name) => name.tagName),
        ["H3", "H3"],
      );
    }
    await app.unmount();
  }
  window.localStorage.removeItem(DISPLAY_KEY);
});

test("an opened table stays open through By date, the list display and back", async () => {
  const many = Array.from({ length: 11 }, (_, index) => ({
    page_id: id(80 + index),
    title: `Report ${index + 1}`,
    shared: true,
    owner: SOL,
    role: "viewer",
    updated_at: ago((index + 1) * HOUR),
  }));
  window.localStorage.setItem(DISPLAY_KEY, "grid");
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool([], many),
        clock: fixedClock(),
        view: { access: "shared" },
      }),
    ),
  );
  const { host } = app;
  const cards = () => host.querySelectorAll(".person-card").length;
  assert.equal(cards(), 8);
  await click(host.querySelector("button.person-more"));
  await settle();
  assert.equal(cards(), 11);
  await click(arrangeButtons(host)[1]);
  await settle();
  assert.equal(host.querySelector(".person-table"), null);
  await click(arrangeButtons(host)[0]);
  await settle();
  assert.equal(cards(), 11, "open after By date and back");
  await click(button(host, "List view"));
  await settle();
  assert.equal(host.querySelector(".person-table"), null);
  await click(button(host, "Grid view"));
  await settle();
  assert.equal(cards(), 11, "open after the list display and back");
  assert.equal(host.querySelector(".person-more"), null);
  await app.unmount();
  window.localStorage.removeItem(DISPLAY_KEY);
});

test("All Pages still says Shared for a shared row, whatever its role", async () => {
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool([], [...CATALOG, SHARED[0]]),
        projects: PROJECTS,
        clock: fixedClock(),
        view: { group: null },
      }),
    ),
  );
  assert.deepEqual(text(app.host, ".index-columns span"), ["Name", "Source", "Last activity"]);
  assert.deepEqual(text(app.host, ".index-row-shared"), ["Shared", "Shared"]);
  assert.equal(app.host.querySelector(".index-row-access"), null);
  assert.equal(app.host.querySelector(".library-owner-avatar"), null);
  await app.unmount();
});

test("a search is headed Search results, with the list it searched", async () => {
  for (const [view, expected] of [
    [{ query: "a" }, { title: "Search results", note: null, create: true, home: "/" }],
    [
      { query: "a", access: "shared" },
      { title: "Search results", note: "in Shared with you", create: false, home: "/" },
    ],
    [
      { query: "a", projectId: "none" },
      { title: "Search results", note: "in Loose Pages", create: true, home: "/" },
    ],
    [
      { query: "a", projectId },
      { title: "Launch", note: "Search results", create: false, home: "/" },
    ],
    [{ projectId }, { title: "Launch", note: "2 Pages", create: false, home: "/" }],
  ]) {
    const app = await mount(
      createElement(
        Library,
        libraryProps({ tool: catalogTool(), projects: PROJECTS, clock: fixedClock(), view }),
      ),
    );
    assert.deepEqual(head(app.host), expected, JSON.stringify(view));
    await app.unmount();
  }
});

test("an address with a Project lists the Pages in that Project under its name, with its intro's controls", async () => {
  const calls = [];
  const views = [];
  const props = libraryProps({
    tool: catalogTool(calls),
    view: { projectId },
    projects: [
      { project_id: projectId, title: "Launch", description: "Where the launch lives." },
      PROJECTS[1],
    ],
    clock: fixedClock(),
    onViewChange: (view, how) => views.push([view, how]),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.equal(host.querySelector(".project-filter-bar"), null, "nothing here picks a Project");
  // No access filter: a member's Pages in a shared Project list too.
  assert.deepEqual(calls.at(-1), { limit: 50, project_id: projectId });
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap", "Launch"]);
  assert.deepEqual(head(host), { title: "Launch", note: "2 Pages", create: false, home: "/" });
  assert.ok(host.querySelector(".library-project-banner h1 svg.library-project-banner-icon"));
  assert.deepEqual(text(host, ".library-project-banner-desc"), ["Where the launch lives."]);
  const about = host.querySelector(".library-project-banner button.library-project-about");
  assert.equal(about.textContent, "Read more about Launch");
  assert.equal(about.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector(".library-project-doc").id, about.getAttribute("aria-controls"));
  assert.equal(host.querySelector(".library-project-doc").hidden, true);
  // list_projects gave no role here, so the way to the document is "Open".
  const edit = host.querySelector(".library-project-banner a.library-project-edit");
  assert.equal(edit.getAttribute("href"), `/project/${projectId}`, "the Project's own content");
  assert.equal(edit.textContent, "Open Launch");
  assert.ok(button(host, "Grid view"), "the listing keeps its display toggle");
  assert.equal(sortButtons(host).length, 2, "and its sort");

  await app.rerender(createElement(Library, { ...props, view: { access: "shared" } }));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50, access: "shared" }, "the shared list takes none");
  await app.rerender(createElement(Library, { ...props, view: { projectId: prjNotes } }));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50, project_id: prjNotes });
  assert.deepEqual(views, [], "views the address gave report nothing back");
  // No description: the button alone, and nothing that clears a filter.
  assert.equal(host.querySelector(".library-project-banner-desc"), null);
  assert.equal(host.querySelector(".library-project-about").textContent, "About this Project");
  assert.equal(host.querySelector(".library-project-edit"), null);
  assert.equal(button(host, "Clear Project filter"), undefined, "Home is the way out");
  await app.unmount();

  // An address naming a Project the account's Projects don't hold still
  // filters: list_projects may predate its creation. Only list_pages can say it's unknown.
  for (const projects of [[], PROJECTS.filter((project) => project.project_id !== prjNotes)]) {
    const unknown = await mount(
      createElement(
        Library,
        libraryProps({
          tool: catalogTool(),
          view: { projectId: prjNotes },
          projects,
          clock: fixedClock(),
        }),
      ),
    );
    assert.equal(head(unknown.host).title, "Project Pages");
    assert.deepEqual(text(unknown.host, ".index-row-link"), ["Archive"]);
    assert.equal(unknown.host.querySelector(".library-filter-notice"), null);
    await unknown.unmount();
  }
});

test("entering a shared Project hides previous rows and shows roles in either display", async () => {
  const pending = deferred();
  const props = libraryProps({
    tool: async (operation, args) =>
      operation !== "list_pages"
        ? {}
        : args.project_id
          ? pending.promise
          : { pages: [{ page_id: id(1), title: "Loose Page" }] },
    projects: [{ project_id: projectId, title: "Launch", role: "viewer" }],
    clock: fixedClock(),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(text(host, ".index-row-link"), ["Loose Page"]);
  await app.rerender(createElement(Library, { ...props, view: { projectId } }));
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), []);
  await act(async () =>
    pending.resolve({ pages: [{ page_id: id(2), title: "Inside", shared: true, role: "viewer" }] }),
  );
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), ["Inside"]);
  assert.match(head(host).note, /Project viewer/);
  assert.deepEqual(text(host, ".index-row-access"), ["Can view"]);
  await click(button(host, "Grid view"));
  await settle();
  assert.deepEqual(text(host, ".index-card-access"), ["Can view"]);
  await click(button(host, "List view"));
  await app.unmount();
});

test("Read more folds a Project's own content open in place, and Show less folds it back", async () => {
  const asked = [];
  const answers = [];
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    asked.push(String(url));
    return new Promise((resolve, reject) => {
      answers.push(resolve);
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
    });
  };
  const preview = (content, extra = {}, principal = "user:alice") =>
    Response.json({
      identity: { principal },
      access: { canRead: true },
      page_id: id(1),
      preview: { title: "Launch", blocks: [{ id: "b1", content }], truncated: false, ...extra },
    });
  const props = libraryProps({
    tool: catalogTool(),
    view: { projectId },
    projects: [
      {
        project_id: projectId,
        title: "Launch",
        description: "Where the launch lives.",
        role: "editor",
      },
      PROJECTS[1],
    ],
    clock: fixedClock(),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  const about = () => host.querySelector(".library-project-banner .library-project-about");
  const region = () => host.querySelector(".library-project-doc");
  const rows = () => text(host, ".index-row-link");
  try {
    const listed = rows();
    assert.equal(host.querySelector(".library-project-edit").textContent, "Edit Launch");
    assert.equal(
      host.querySelector(".library-project-edit").getAttribute("href"),
      `/project/${projectId}`,
    );
    await click(about());
    assert.deepEqual(asked, [`/api/projects/${projectId}/intro`]);
    assert.equal(about().textContent, "Show less");
    assert.equal(about().getAttribute("aria-expanded"), "true");
    assert.equal(region().id, about().getAttribute("aria-controls"));
    assert.equal(region().hidden, false);
    assert.ok(region().querySelector('[role="status"] [data-slot="skeleton"]'), "a shimmer");
    assert.deepEqual(rows(), listed, "the listing stays");
    await act(async () =>
      answers[0](
        preview([
          ["h2", {}, "Plan"],
          ["p", {}, "Ship in May."],
        ]),
      ),
    );
    await settle();
    assert.equal(region().querySelector(".preview-content h2").textContent, "Plan");
    assert.equal(region().querySelector(".preview-content p").textContent, "Ship in May.");
    assert.equal(region().querySelector("[contenteditable]"), null, "read-only");
    assert.deepEqual(text(host, ".library-project-banner-desc"), ["Where the launch lives."]);

    await click(about());
    assert.equal(about().textContent, "Read more about Launch");
    assert.equal(region().hidden, true);
    assert.equal(region().textContent, "");
    assert.deepEqual(rows(), listed);
    // Opened again, the intro it read shows at once, with no second read.
    await click(about());
    assert.equal(asked.length, 1);
    assert.equal(region().querySelector(".preview-content h2").textContent, "Plan");
    await click(about());

    // Another Project's listing starts folded, and keeps nothing of the first.
    const notes = { ...props, view: { projectId: prjNotes } };
    await app.rerender(createElement(Library, notes));
    await settle();
    assert.equal(about().textContent, "About this Project");
    assert.equal(about().getAttribute("aria-expanded"), "false");
    assert.equal(region().hidden, true);
    assert.equal(host.querySelector(".library-project-edit"), null);
    await click(about());
    assert.equal(asked.at(-1), `/api/projects/${prjNotes}/intro`);
    assert.equal(host.querySelector(".library-project-edit").textContent, "Open Notes");

    // A read folded away never shows, nor does it when another is asked.
    await click(about());
    await act(async () => answers[1](preview([["p", {}, "Late."]])));
    await settle();
    assert.equal(region().hidden, true);
    await click(about());
    assert.equal(asked.length, 3);
    assert.ok(region().querySelector('[data-slot="skeleton"]'));

    // A failure a retry can help says so, with another try. The try moves
    // the keyboard to the fold button, which stays.
    await act(async () => answers[2](Response.json({ error: "no" }, { status: 503 })));
    await settle();
    assert.match(region().textContent, /The intro didn’t load\./);
    assert.ok(host.querySelector(".library-project-edit"));
    button(region(), "Try again").focus();
    await click(button(region(), "Try again"));
    assert.equal(asked.length, 4);
    assert.equal(document.activeElement, about(), "focus is on the fold button");
    await act(async () => answers[3](preview([["p", {}]])));
    await settle();
    assert.equal(region().textContent, "This Project has no intro yet.");

    // Back on the first Project its intro is read again.
    await app.rerender(createElement(Library, props));
    await settle();
    assert.equal(region().hidden, true);
    await click(about());
    assert.equal(asked.length, 5);
    // A refusal no retry can change says so, with no way to ask again.
    await act(async () =>
      answers[4](Response.json({ error: "Document access denied" }, { status: 403 })),
    );
    await settle();
    assert.equal(region().textContent, "This Project’s intro isn’t available.");
    assert.equal(button(region(), "Try again"), undefined);
    assert.equal(host.querySelector(".library-project-edit").textContent, "Edit Launch");

    // An answer for another account is the same refusal.
    await click(about());
    await click(about());
    assert.equal(asked.length, 6, "a failure is not kept");
    await act(async () => answers[5](preview([["p", {}, "Theirs."]], {}, "user:bob")));
    await settle();
    assert.equal(region().textContent, "This Project’s intro isn’t available.");

    // A preview cut short before its first block is not an empty intro.
    await click(about());
    await click(about());
    await act(async () =>
      answers[6](
        Response.json({
          identity: { principal: "user:alice" },
          access: { canRead: true },
          page_id: id(1),
          preview: { title: "Launch", blocks: [], truncated: true },
        }),
      ),
    );
    await settle();
    assert.equal(region().textContent, "The rest is in the Project’s own document.");
  } finally {
    globalThis.fetch = fetchBefore;
    await app.unmount();
  }
});

test("a Project the account can't list says so and offers to clear the filter", async () => {
  const calls = [];
  const views = [];
  const banners = [];
  const projectRefreshes = [];
  const missing = "prj_9b160b47-6df1-4983-81eb-489ca5a26812";
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async (name, args) => {
          calls.push(args);
          if (args.project_id)
            throw Object.assign(Error("Project not found"), {
              status: 404,
              code: "project_not_found",
            });
          return catalogTool()(name, args);
        },
        view: { projectId: missing },
        projects: PROJECTS,
        clock: fixedClock(),
        onViewChange: (view, how) => views.push([view, how]),
        onError: (message) => banners.push(message),
        onRefreshProjects: (options) => projectRefreshes.push(options ?? {}),
      }),
    ),
  );
  const { host } = app;
  assert.equal(host.querySelector(".library-project-banner"), null, "no banner names it");
  const notice = host.querySelector(".library-filter-notice");
  assert.match(notice.textContent, /This Project isn't one you can open\./);
  assert.equal(button(host, "Try again"), undefined, "clearing the filter is the way out");
  assert.deepEqual(banners, [], "the notice says it, not the banner");
  assert.deepEqual(
    projectRefreshes,
    [],
    "already-absent Project IDs do not trigger an extra list_projects call",
  );
  // Returning to the tab does not loop 404s for the missing Project, while
  // still asking the shell to refresh the Project list.
  const callsBeforeReturn = calls.length;
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  await settle();
  assert.equal(calls.length, callsBeforeReturn, "tab return does not re-request a missing Project");
  assert.deepEqual(projectRefreshes, [{}]);
  await click(button(host, "Clear Project filter"));
  await settle();
  assert.deepEqual(calls.at(-1), { limit: 50 }, "Clear returns to every Page");
  assert.deepEqual(views.at(-1), [
    { query: "", access: null, sort: "activity", projectId: null, group: "date" },
    { replace: false },
  ]);
  assert.equal(host.querySelector(".library-filter-notice"), null);
  assert.equal(text(host, ".index-row-link").length, 5, "shared Pages too");
  await app.unmount();
});

test("a listed Project that returns project_not_found asks to refresh Projects", async () => {
  const projectRefreshes = [];
  const calls = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async (name, args) => {
          calls.push(args);
          if (args.project_id === projectId)
            throw Object.assign(Error("Project not found"), {
              status: 404,
              code: "project_not_found",
            });
          return catalogTool()(name, args);
        },
        view: { projectId },
        projects: PROJECTS,
        clock: fixedClock(),
        onRefreshProjects: (options) => projectRefreshes.push(options ?? {}),
      }),
    ),
  );
  const { host } = app;
  assert.deepEqual(projectRefreshes.at(-1), { fresh: true });
  projectRefreshes.splice(0, projectRefreshes.length, { fresh: true });
  assert.equal(
    host.querySelector(".library-project-banner"),
    null,
    "a stale Project list cannot override a refusal",
  );
  assert.match(
    host.querySelector(".library-filter-notice")?.textContent ?? "",
    /This Project isn't one you can open\./,
  );
  const callsBeforeReturn = calls.length;
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => window.dispatchEvent(new window.Event("focus")));
  await settle();
  assert.equal(calls.length, callsBeforeReturn, "tab return does not retry project_not_found");
  assert.deepEqual(projectRefreshes, [{ fresh: true }, {}]);
  await app.unmount();
});

test("an empty listing says why, for its tab, Project and search", async () => {
  for (const [view, message] of [
    [{}, "No Pages yet. Start one from New."],
    [{ access: "owned" }, "You have no Pages yet. Start one from New."],
    [{ access: "shared" }, "Nothing is shared with you yet."],
    [{ projectId }, "No Pages in this Project."],
    [{ query: "zz" }, "No Pages match “zz”."],
  ]) {
    const app = await mount(
      createElement(Library, libraryProps({ tool: catalogTool([], []), view })),
    );
    assert.equal(app.host.querySelector(".library-empty").textContent, message);
    await app.unmount();
  }
});

test("sort by title, and group by Project or date with headings and counts", async () => {
  const calls = [];
  const views = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool(calls),
        projects: PROJECTS,
        clock: fixedClock(),
        onViewChange: (view, how) => views.push([view, how]),
      }),
    ),
  );
  const { host } = app;
  const headings = () =>
    [...host.querySelectorAll(".library-group-heading")].map((heading) => [
      heading.querySelector(".library-group-label").textContent,
      heading.querySelector(".library-group-count [aria-hidden=true]").textContent,
    ]);

  // Default `/` groups by date without sending another request.
  assert.equal(groupButton(host, "By date").getAttribute("aria-pressed"), "true");
  assert.equal(groupButton(host, "By Project").getAttribute("aria-pressed"), "false");
  assert.equal(calls.length, 2, "StrictMode's two loads, no extra request");
  assert.deepEqual(headings(), [
    ["Today", "2"],
    ["Yesterday", "1"],
    ["Previous 7 days", "1"],
    ["September 2026", "1"],
  ]);
  const today = host.querySelector('ul[aria-label="Today"]');
  assert.deepEqual(
    [...today.querySelectorAll(".index-row-link")].map((link) => link.textContent),
    ["Roadmap", "Launch"],
  );
  assert.equal(host.querySelectorAll(".index-columns").length, 1, "one column header");

  // Clicking the active group button ungroups into one list named Pages and writes group: null (?group=none).
  await click(groupButton(host, "By date"));
  await settle();
  assert.equal(calls.length, 2, "grouping is presentation: no request");
  assert.equal(host.querySelector(".library-group"), null);
  assert.ok(host.querySelector('ul.index-page-list[aria-label="Pages"]'), "one list named Pages");
  assert.deepEqual(views.at(-1), [
    { query: "", access: null, sort: "activity", projectId: null, group: null },
    { replace: false },
  ]);

  await click(groupButton(host, "By date"));
  await settle();
  assert.equal(calls.length, 2, "grouping is presentation: no request");
  assert.deepEqual(headings(), [
    ["Today", "2"],
    ["Yesterday", "1"],
    ["Previous 7 days", "1"],
    ["September 2026", "1"],
  ]);
  assert.deepEqual(views.at(-1)[0].group, "date");
  assert.deepEqual(views.at(-1)[1], { replace: false });

  await click(groupButton(host, "By Project"));
  await settle();
  assert.deepEqual(
    text(host, ".index-columns span"),
    ["Name", "Last activity"],
    "the group heading names the source, so the column goes",
  );
  assert.equal(host.querySelector(".index-cell-source"), null);
  assert.deepEqual(headings(), [
    ["Launch", "2"],
    ["Shared with you", "1"],
    ["Loose Pages", "1"],
    ["Notes", "1"],
  ]);
  const launch = host.querySelector(".library-group-heading a");
  assert.equal(launch.getAttribute("href"), `/?project=${projectId}`);
  assert.equal(
    host.querySelector('ul[aria-label="Shared with you"] .index-row-project'),
    null,
    "a shared row never reveals a Project",
  );

  await pick(host, "Sort", "Title");
  assert.deepEqual(calls.at(-1), { limit: 50, sort: "title" });
  assert.deepEqual(text(host, ".index-row-link"), [
    "Archive",
    "Launch",
    "Roadmap",
    "Loose notes",
    "Their plan",
  ]);
  assert.deepEqual(headings(), [
    ["Notes", "1"],
    ["Launch", "2"],
    ["Loose Pages", "1"],
    ["Shared with you", "1"],
  ]);
  const dateBtn = groupButton(host, "By date");
  assert.equal(dateBtn.getAttribute("aria-disabled"), "true", "date groups need Last activity");
  assert.match(dateBtn.getAttribute("title"), /Sort by Last activity to group by date/);
  await click(dateBtn);
  assert.equal(groupButton(host, "By Project").getAttribute("aria-pressed"), "true");

  // Switching back to Last activity while grouped by Project keeps Project grouping.
  await pick(host, "Sort", "Last activity");
  assert.equal(groupButton(host, "By Project").getAttribute("aria-pressed"), "true");
  await click(groupButton(host, "By date"));
  await settle();
  await pick(host, "Sort", "Title");
  assert.equal(host.querySelector(".library-group"), null, "title sort ungroups date groups");
  assert.equal(groupButton(host, "By date").getAttribute("aria-pressed"), "false");
  assert.equal(groupButton(host, "By Project").getAttribute("aria-pressed"), "false");
  assert.deepEqual(views.at(-1), [
    { query: "", access: null, sort: "title", projectId: null, group: null },
    { replace: false },
  ]);
  // Switching Last activity -> Title -> Last activity returns cleanly to default By date.
  await pick(host, "Sort", "Last activity");
  assert.equal(groupButton(host, "By date").getAttribute("aria-pressed"), "true");
  assert.deepEqual(headings(), [
    ["Today", "2"],
    ["Yesterday", "1"],
    ["Previous 7 days", "1"],
    ["September 2026", "1"],
  ]);
  assert.deepEqual(views.at(-1), [
    { query: "", access: null, sort: "activity", projectId: null, group: "date" },
    { replace: false },
  ]);
  await app.unmount();
});

test("group headings fold their rows, keep their counts, and remember folds per account", async () => {
  window.localStorage.removeItem("nteract.pages.folds");
  const calls = [];
  const pages = [
    ...CATALOG,
    { page_id: id(6), title: "Later", project_id: projectId, updated_at: ago(3 * HOUR) },
  ];
  // The first page leaves Later for Load more, which joins the folded Launch.
  const tool = async (name, args) => {
    calls.push(args);
    if (args.cursor === "more") return { pages: [pages[5]], next_cursor: null };
    return { pages: CATALOG, next_cursor: "more" };
  };
  const props = libraryProps({
    tool,
    principal: "user:alice",
    projects: PROJECTS,
    clock: fixedClock(),
    view: { group: "project" },
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  const toggle = (label) =>
    [...host.querySelectorAll(".library-group-toggle")].find(
      (element) => element.querySelector(".library-group-label").textContent === label,
    );
  const state = () =>
    [...host.querySelectorAll(".library-group")].map((section) => {
      const button = section.querySelector(".library-group-toggle");
      const list = section.querySelector("ul");
      assert.equal(button.getAttribute("aria-controls"), list.id, "the button names its list");
      return [
        button.querySelector(".library-group-label").textContent,
        button.querySelector(".library-group-count [aria-hidden=true]").textContent,
        button.getAttribute("aria-expanded"),
        list.hidden,
        list.querySelectorAll("li").length,
      ];
    });
  assert.deepEqual(state(), [
    ["Launch", "2", "true", false, 2],
    ["Shared with you", "1", "true", false, 1],
    ["Loose Pages", "1", "true", false, 1],
    ["Notes", "1", "true", false, 1],
  ]);
  const launch = host.querySelector(".library-group-heading");
  assert.equal(launch.tagName, "H2");
  assert.equal(launch.querySelector("a").getAttribute("href"), `/?project=${projectId}`);
  assert.equal(launch.querySelector("a").getAttribute("aria-label"), "Show Project Launch");
  assert.equal(launch.querySelector("button a"), null, "the Project link sits beside the button");
  assert.equal(
    host.querySelector(".library-group").getAttribute("aria-labelledby"),
    launch.querySelector(".library-group-label").id,
    "a section is named by its label alone",
  );

  await click(toggle("Launch"));
  await click(toggle("Shared with you"));
  assert.deepEqual(state(), [
    ["Launch", "2", "false", true, 0],
    ["Shared with you", "1", "false", true, 0],
    ["Loose Pages", "1", "true", false, 1],
    ["Notes", "1", "true", false, 1],
  ]);
  assert.deepEqual(JSON.parse(window.localStorage.getItem("nteract.pages.folds")), {
    v: 1,
    accounts: [["user:alice", { project: [`project:${projectId}`, "shared"] }]],
  });
  assert.equal(calls.length, 2, "folding asks for nothing: StrictMode's two loads");

  // Load more brings a row into the folded Launch: it counts, and stays folded.
  await click(button(host, "Load more Pages"));
  await settle();
  assert.deepEqual(state()[0], ["Launch", "3", "false", true, 0]);
  assert.equal(host.querySelector(".library-fold-button"), null, "no collapse-all toolbar button");

  // Unfolding every group returns localStorage to clean state; folding again survives remount per account.
  await click(toggle("Launch"));
  await click(toggle("Shared with you"));
  assert.equal(window.localStorage.getItem("nteract.pages.folds"), null, "nothing left to keep");
  await click(toggle("Launch"));
  await app.unmount();
  const renamed = [{ project_id: projectId, title: "Launch, renamed" }, PROJECTS[1]];
  const again = await mount(createElement(Library, { ...props, projects: renamed }));
  const heading = again.host.querySelector(".library-group-toggle");
  assert.equal(heading.querySelector(".library-group-label").textContent, "Launch, renamed");
  assert.equal(heading.getAttribute("aria-expanded"), "false", "a Project folds by its ID");
  await again.unmount();
  const bob = await mount(createElement(Library, { ...props, principal: "user:bob" }));
  assert.equal(
    bob.host.querySelector(".library-group-toggle").getAttribute("aria-expanded"),
    "true",
    "another account keeps its own folds",
  );
  // Date groups fold apart from Project groups.
  await click(groupButton(bob.host, "By date"));
  await settle();
  assert.ok(
    [...bob.host.querySelectorAll(".library-group-toggle")].every(
      (element) => element.getAttribute("aria-expanded") === "true",
    ),
  );
  await click(groupButton(bob.host, "By date"));
  await settle();
  assert.equal(bob.host.querySelector(".library-group-toggle"), null);
  await bob.unmount();
  window.localStorage.removeItem("nteract.pages.folds");
});

test("each group heading wears its accent: Projects by ID, fixed groups, and dates by age", async () => {
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool(),
        projects: PROJECTS,
        clock: fixedClock(),
        view: { group: "project" },
      }),
    ),
  );
  const accents = () =>
    [...app.host.querySelectorAll(".library-group-heading")].map((heading) => [
      heading.querySelector(".library-group-label").textContent,
      heading.dataset.accent,
    ]);
  assert.deepEqual(accents(), [
    ["Launch", "5"],
    ["Shared with you", "shared"],
    ["Loose Pages", "items"],
    ["Notes", "4"],
  ]);
  await click(groupButton(app.host, "By date"));
  await settle();
  assert.deepEqual(accents(), [
    ["Today", "date"],
    ["Yesterday", "date"],
    ["Previous 7 days", "date"],
    ["September 2026", "date"],
  ]);
  await app.unmount();
});

test("a new view keeps the results in place: no status line above them, and one box for loading and empty", async () => {
  // Nothing is shared with this account. While `held`, each list_pages waits
  // for its answer. The account's own rows are not shared Pages, so Shared
  // with you holds a skeleton in the same body and never lists them.
  const own = catalogTool(
    [],
    CATALOG.filter((page) => !page.shared),
  );
  let held = false;
  const answers = [];
  const tool = (name, args) => {
    if (!held) return own(name, args);
    const answer = deferred();
    answers.push(() => own(name, args).then(answer.resolve));
    return answer.promise;
  };
  const release = async () => {
    for (const answer of answers.splice(0)) await answer();
    await settle();
  };
  const props = libraryProps({ tool, projects: PROJECTS, clock: fixedClock() });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  const body = host.querySelector(".library-body");
  const progress = host.querySelector(".library-controls .library-progress");
  assert.ok(body && progress);
  assert.equal(progress.dataset.active, "false");
  const controls = host.querySelector(".library-controls");
  assert.equal(body.previousElementSibling, controls, "the body follows the control row");

  held = true;
  await app.rerender(createElement(Library, { ...props, view: { access: "shared" } }));
  assert.equal(host.querySelector(".library-body"), body, "the same body stays");
  assert.deepEqual(
    head(host),
    { title: "Shared with you", note: null, create: false, home: "/" },
    "the rows that still show are not the new list's count",
  );
  assert.equal(progress.dataset.active, "true", "the bar runs");
  assert.equal(body.dataset.stale, "true");
  assert.equal(host.querySelector(".index-searching"), null, "no line pushed above the rows");
  assert.equal(body.querySelector(".sr-only[role=status]").textContent, "Loading…");
  assert.equal(body.querySelector(".library-results"), null, "own Pages are not listed as shared");
  assert.ok(body.querySelector(".nb-skeleton"), "a skeleton holds their place");
  assert.equal(body.previousElementSibling, controls);

  await release();
  assert.equal(progress.dataset.active, "false");
  assert.equal(body.dataset.stale, "false");
  assert.equal(body.querySelector(".sr-only[role=status]").textContent, "");
  const empty = body.querySelector(".library-state .library-empty");
  assert.equal(empty.textContent, "Nothing is shared with you yet.");
  const art = body.querySelector(".empty-state-art");
  assert.equal(art.getAttribute("src"), "/empty-shared.webp");
  assert.equal(art.getAttribute("referrerpolicy"), "no-referrer");
  art.dispatchEvent(new window.Event("error"));
  assert.equal(art.getAttribute("src"), "/empty-shared.webp?default");

  // Back to All: nothing to dim, so Loading… takes the empty message's box.
  await app.rerender(createElement(Library, { ...props, view: {} }));
  const state = body.querySelector(".library-state");
  assert.equal(state.getAttribute("role"), "status");
  assert.equal(state.textContent, "Loading…");
  assert.equal(progress.dataset.active, "true");
  held = false;
  await release();
  assert.ok(body.querySelector(".library-results"));
  assert.equal(body.querySelector(".library-state"), null);
  await app.unmount();
});

test("Sort is two segments: the chosen one is pressed, and a choice goes to the address", async () => {
  const views = [];
  const calls = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool(calls),
        clock: fixedClock(),
        onViewChange: (view, how) => views.push([view, how]),
      }),
    ),
  );
  const { host } = app;
  const pressed = () => sortButtons(host).map((button) => button.getAttribute("aria-pressed"));
  const chosen = () => host.querySelector(".library-sort-switch").dataset.chosen;
  assert.equal(menuButton(host, "Sort"), null, "no Sort menu");
  assert.deepEqual(
    sortButtons(host).map((button) => button.textContent),
    ["Last activity", "Title"],
  );
  assert.deepEqual(pressed(), ["true", "false"]);
  assert.equal(chosen(), "0");
  for (const button of sortButtons(host)) {
    assert.equal(button.type, "button");
    assert.notEqual(button.tabIndex, -1, "Tab reaches each segment");
  }

  await pick(host, "Sort", "Title");
  assert.deepEqual(pressed(), ["false", "true"]);
  assert.equal(chosen(), "1", "the thumb's place follows the choice");
  assert.equal(calls.at(-1).sort, "title");
  assert.equal(views.at(-1)[0].sort, "title");
  assert.deepEqual(views.at(-1)[1], { replace: false }, "a choice is a history entry");

  // The chosen segment again changes nothing.
  const before = [calls.length, views.length];
  await pick(host, "Sort", "Title");
  assert.deepEqual([calls.length, views.length], before);

  await pick(host, "Sort", "Last activity");
  assert.deepEqual(pressed(), ["true", "false"]);
  assert.equal(chosen(), "0");
  assert.equal(views.at(-1)[0].sort, "activity");
  await app.unmount();
});

test("Sort is the menu when there are not exactly two orders", async () => {
  const two = [
    { value: "activity", label: "Last activity", dated: true },
    { value: "title", label: "Title", dated: false },
  ];
  for (const sorts of [[...two, { value: "created", label: "Created", dated: true }], [two[0]]]) {
    const chose = [];
    const app = await mount(
      createElement(SortSwitch, { value: "activity", sorts, onChoose: (sort) => chose.push(sort) }),
    );
    const { host } = app;
    assert.equal(host.querySelector(".library-sort-switch"), null, "no segments");
    const button = menuButton(host, "Sort");
    assert.equal(button.getAttribute("aria-label"), "Sort: Last activity");
    await click(button);
    assert.deepEqual(
      menuItems(host).map((item) => item.querySelector(".library-menu-label").textContent),
      sorts.map((entry) => entry.label),
    );
    await click(menuItem(host, sorts.at(-1).label));
    assert.deepEqual(chose, sorts.length > 1 ? [sorts.at(-1).value] : []);
    await app.unmount();
  }
  // Two orders: the segments, and no menu.
  const app = await mount(
    createElement(SortSwitch, { value: "title", sorts: two, onChoose: () => {} }),
  );
  assert.equal(menuButton(app.host, "Sort"), null);
  assert.equal(app.host.querySelector(".library-sort-switch").dataset.chosen, "1");
  await app.unmount();
});

test("the menus open from the keyboard, move with arrows, and Escape returns focus", async () => {
  const app = await mount(
    createElement(ChoiceMenu, {
      label: "Sort",
      choices: [
        { value: "activity", label: "Last activity" },
        { value: "title", label: "Title" },
      ],
      value: "activity",
      onChoose: () => {},
    }),
  );
  const { host } = app;
  const sort = menuButton(host, "Sort");
  assert.equal(sort.getAttribute("aria-expanded"), "false");
  await key(sort, { key: "ArrowDown" });
  await frame();
  assert.equal(sort.getAttribute("aria-expanded"), "true");
  const menu = host.querySelector('[role="menu"]');
  assert.equal(menu.getAttribute("aria-label"), "Sort");
  assert.equal(sort.getAttribute("aria-controls"), menu.id);
  assert.equal(document.activeElement, menuItem(host, "Last activity"), "focus on the checked one");
  await key(menu, { key: "ArrowDown" });
  assert.equal(document.activeElement, menuItem(host, "Title"));
  await key(menu, { key: "ArrowDown" });
  assert.equal(document.activeElement, menuItem(host, "Last activity"), "arrows wrap");
  await key(menu, { key: "End" });
  assert.equal(document.activeElement, menuItem(host, "Title"));
  await key(menu, { key: "Escape" });
  assert.equal(host.querySelector('[role="menu"]'), null);
  assert.equal(document.activeElement, sort);
  await click(sort);
  await act(() =>
    document.body.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true })),
  );
  assert.equal(host.querySelector('[role="menu"]'), null, "a pointer outside closes it");
  await app.unmount();
});

test("/ focuses the search unless a field or editor has the keyboard", async () => {
  const app = await mount(
    createElement(Library, libraryProps({ tool: catalogTool(), clock: fixedClock() })),
  );
  const input = app.host.querySelector('input[type="search"]');
  assert.equal(input.getAttribute("aria-keyshortcuts"), "/");
  await key(document.body, { key: "/" });
  assert.equal(document.activeElement, input);
  input.blur();
  const field = document.createElement("textarea");
  document.body.append(field);
  field.focus();
  await key(field, { key: "/" });
  assert.equal(document.activeElement, field, "typing a slash stays in the field");
  field.remove();
  await key(document.body, { key: "/", metaKey: true });
  assert.notEqual(document.activeElement, input, "a shortcut with a modifier is someone else's");
  await app.unmount();
});

test("drafts on this device lead All Pages and the account's own, and the offline fallback lists local copies", async () => {
  const drafts = [
    { page_id: id(8), title: "Draft", pending: true, updated_at: ago(60 * 1000) },
    { page_id: id(1), title: "Roadmap", pending: false, updated_at: ago(HOUR) },
  ];
  const props = libraryProps({
    tool: catalogTool(),
    projects: PROJECTS,
    drafts,
    clock: fixedClock(),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(text(host, ".index-row-link").slice(0, 2), ["Draft", "Roadmap"]);
  assert.equal(host.querySelector(".library-group-label").textContent, "On this device");
  assert.deepEqual(text(host, ".index-row-local"), [], "one label: the heading says it");
  assert.equal(text(host, ".index-row-link").filter((title) => title === "Roadmap").length, 1);
  // The server's search can't see a draft; its title is searched here.
  const input = host.querySelector('input[type="search"]');
  await setInput(input, "dra");
  await submitSearch(host);
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), ["Draft"]);
  await setInput(input, "road");
  await submitSearch(host);
  await settle();
  assert.deepEqual(text(host, ".index-row-link"), ["Roadmap"]);
  await setInput(input, "");
  await submitSearch(host);
  await settle();
  await click(groupButton(host, "By Project"));
  await settle();
  assert.equal(host.querySelector(".library-group-label").textContent, "On this device");
  await click(groupButton(host, "By Project"));
  await settle();
  assert.deepEqual(text(host, ".index-row-local"), ["On this device"]);
  await app.rerender(createElement(Library, { ...props, view: { access: "owned", group: null } }));
  await settle();
  assert.deepEqual(text(host, ".index-row-local"), ["On this device"]);
  await app.rerender(createElement(Library, { ...props, view: { access: "shared", group: null } }));
  await settle();
  assert.deepEqual(text(host, ".index-row-local"), [], "a draft is never shared");
  await app.unmount();

  const errors = [];
  const offline = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async () => {
          throw new TypeError("Failed to fetch");
        },
        drafts,
        clock: fixedClock(),
        onError: (message) => errors.push(message),
      }),
    ),
  );
  assert.deepEqual(text(offline.host, ".index-row-link"), ["Draft", "Roadmap"]);
  assert.equal(offline.host.querySelector(".library-group-label").textContent, "On this device");
  await click(groupButton(offline.host, "By date"));
  await settle();
  assert.deepEqual(text(offline.host, ".index-row-local"), ["On this device", "On this device"]);
  assert.ok(button(offline.host, "Try again"));
  assert.equal(errors.length > 0, true, "the banner says the server is unreachable");
  await offline.unmount();
});

test("the grid needs no flag, remembers either display mode, and never nests links", async () => {
  const events = [];
  const props = libraryProps({
    tool: async () => ({
      pages: [
        { page_id: id(1), title: "Roadmap", project_id: projectId, updated_at: twoDaysAgo },
        { page_id: id(2), title: "Launch", project_id: projectId },
        { page_id: id(3), title: "Loose notes" },
      ],
      next_cursor: null,
    }),
    projects: [{ project_id: projectId, title: "Launch" }],
    onOpen: (pageId) => events.push(["open", pageId]),
    onCopyLink: (id, path) => events.push(["copy", id, path]),
    onWarm: () => events.push(["warm"]),
  });
  window.localStorage.clear();
  const mounted = [];
  try {
    const fresh = await mount(createElement(Library, props));
    mounted.push(fresh);
    assert.equal(
      fresh.host.querySelector('button[aria-label="Grid view"]').getAttribute("aria-pressed"),
      "true",
      "the grid is the default",
    );
    assert.ok(fresh.host.querySelector(".index-grid"));
    assert.equal(window.localStorage.getItem("nteract.pages.view"), null, "showing writes nothing");
    await mounted.pop().unmount();

    window.localStorage.setItem("nteract.pages.view", "list");
    const app = await mount(createElement(Library, props));
    mounted.push(app);
    const group = app.host.querySelector('[role=group][aria-label="Display"]');
    assert.ok(group, "the toggle shows without a flag");
    const toggle = (name) => group.querySelector(`button[aria-label="${name}"]`);
    assert.deepEqual(
      [...group.querySelectorAll("button")].map((b) => [
        b.getAttribute("aria-label"),
        b.getAttribute("aria-pressed"),
      ]),
      [
        ["Grid view", "false"],
        ["List view", "true"],
      ],
      "a stored list shows the list",
    );
    assert.deepEqual(
      [...app.host.querySelectorAll(".index-cell-source")].map((cell) => cell.textContent),
      ["Launch", "Launch", "—"],
      "a Page outside any Project shows a dash for its Source",
    );
    assert.equal(app.host.querySelector(".index-grid"), null);

    await click(toggle("Grid view"));
    assert.equal(window.localStorage.getItem("nteract.pages.view"), "grid");
    assert.equal(toggle("Grid view").getAttribute("aria-pressed"), "true");
    assert.equal(app.host.querySelector(".index-columns"), null, "no column header in the grid");
    assert.ok(
      app.host.querySelector('ul.index-grid[aria-label="Previous 7 days"]'),
      "default grid groups by date",
    );
    const results = app.host.querySelector(".library-results");
    const cards = [...results.querySelectorAll(".index-card-link")];
    assert.deepEqual(
      cards.map((card) => [
        card.querySelector(".index-card-title")?.textContent,
        card.querySelector(".index-card-place-name")?.textContent,
        card.getAttribute("href"),
      ]),
      [
        ["Roadmap", "Launch", `/p/${id(1)}/Roadmap`],
        ["Launch", "Launch", `/p/${id(2)}/Launch`],
        ["Loose notes", "Loose Pages", `/p/${id(3)}/Loose-notes`],
      ],
    );
    assert.equal(results.querySelectorAll("a a").length, 0, "a card holds no link inside its link");
    assert.equal(results.querySelectorAll("a").length, 3, "each card is one link");
    assert.equal(results.querySelectorAll(".index-card-preview").length, 3);
    act(() => cards[0].dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
    await click(cards[0]);
    await click(cards[1], { metaKey: true });
    assert.deepEqual(events, [["warm"], ["open", id(1)]]);
    await click(cards[1]);
    assert.deepEqual(events.at(-1), ["open", id(2)]);
    await click(groupButton(app.host, "By date"));
    await settle();
    assert.ok(app.host.querySelector('ul.index-grid[aria-label="Pages"]'), "ungrouped grid");
    await click(groupButton(app.host, "By Project"));
    await settle();
    assert.ok(app.host.querySelector('ul.index-grid[aria-label="Launch"]'), "grouped grid");
    await mounted.pop().unmount();

    const again = await mount(createElement(Library, props));
    mounted.push(again);
    assert.ok(again.host.querySelector(".index-grid"), "a remount reads the stored mode");
    await click(again.host.querySelector('button[aria-label="List view"]'));
    assert.ok(again.host.querySelector(".index-page-list"), "switches back to list view");
    assert.equal(window.localStorage.getItem("nteract.pages.view"), "list");
    await mounted.pop().unmount();

    const list = await mount(createElement(Library, props));
    mounted.push(list);
    assert.ok(list.host.querySelector(".index-page-list"), "a remount remembers the list too");
    assert.equal(
      list.host.querySelector('button[aria-label="List view"]').getAttribute("aria-pressed"),
      "true",
    );
    await mounted.pop().unmount();
  } finally {
    // A failed assertion must not leave a grid mounted.
    for (const app of mounted) await app.unmount();
    window.localStorage.clear();
  }
});

test("grid cards show each Page's card preview, inert, and keep the icon without one", async () => {
  const calls = [];
  const card = {
    v: 1,
    card_hash: "h",
    title: "Roadmap",
    truncated: false,
    rich: true,
    blocks: [
      {
        id: "b1",
        content: [
          ["h1", {}, "Goals"],
          ["p", {}, "See ", ["a", {}, "the plan"], "."],
          [
            "ul",
            { "data-task-list": "true" },
            [
              "li",
              { "data-task-checked": "true" },
              ["input", { checked: "" }],
              ["div", {}, ["p", {}, "Done"]],
            ],
          ],
          ["pre", { "data-language": "mermaid" }, ["code", {}, "flowchart LR"]],
          ["p", {}, ["span", { "data-card-placeholder": "image" }, "A chart"]],
        ],
      },
    ],
  };
  const tool = async (name, args) => {
    calls.push([name, args]);
    if (name === "page_cards")
      return {
        principal: "user:me",
        cards: Object.fromEntries(
          args.page_ids.map((pageId) => [pageId, pageId === id(1) ? card : null]),
        ),
      };
    return {
      pages: [
        { page_id: id(1), title: "Roadmap", content_updated_at: twoDaysAgo },
        { page_id: id(2), title: "Empty" },
      ],
      next_cursor: null,
      principal: "user:me",
    };
  };
  window.localStorage.clear();
  window.localStorage.setItem("nteract.pages.view", "grid");
  // Past the cards' gather window, so their one request has gone out.
  const gathered = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, PAGE_CARDS_GATHER_MS + 100)));
  const mounted = [];
  try {
    const app = await mount(createElement(Library, libraryProps({ tool, principal: "user:me" })));
    mounted.push(app);
    await gathered();
    const cardCalls = calls.filter(([name]) => name === "page_cards");
    assert.deepEqual(cardCalls, [["page_cards", { page_ids: [id(1), id(2)] }]]);
    const [first, second] = app.host.querySelectorAll(".index-card-link");
    const preview = first.querySelector(".page-card-preview");
    assert.ok(preview, "the first card shows its preview");
    assert.equal(preview.getAttribute("aria-hidden"), "true");
    assert.equal(preview.querySelector("h1").textContent, "Goals");
    assert.equal(preview.querySelector(".preview-link").textContent, "the plan");
    assert.equal(preview.querySelector(".preview-check").dataset.checked, "true");
    assert.equal(preview.querySelector("pre").dataset.language, "mermaid");
    assert.equal(preview.querySelector("[data-card-placeholder=image]").textContent, "A chart");
    assert.equal(first.querySelectorAll("a, input, button, img").length, 0, "nothing interactive");
    assert.equal(first.querySelector(".index-card-title")?.textContent, "Roadmap");
    assert.ok(
      preview.compareDocumentPosition(first.querySelector(".index-card-body")) & 4,
      "preview sits above the card footer, matching Home",
    );
    assert.equal(second.querySelector(".page-card-preview"), null);
    assert.ok(second.querySelector(".index-card-placeholder"), "no card keeps the icon");
    await mounted.pop().unmount();

    // List mode never asks for cards (neither inline nor via page_cards).
    window.localStorage.setItem("nteract.pages.view", "list");
    calls.length = 0;
    mounted.push(await mount(createElement(Library, libraryProps({ tool, principal: "user:me" }))));
    await gathered();
    assert.deepEqual(
      calls.filter(([name]) => name === "page_cards"),
      [],
    );
    assert.equal(
      calls.find(([name]) => name === "list_pages")[1].include_cards,
      undefined,
      "list mode omits include_cards",
    );
    await mounted.pop().unmount();

    // Neither does a grid that doesn't know its account.
    window.localStorage.setItem("nteract.pages.view", "grid");
    calls.length = 0;
    mounted.push(await mount(createElement(Library, libraryProps({ tool, principal: null }))));
    await gathered();
    assert.deepEqual(
      calls.filter(([name]) => name === "page_cards"),
      [],
    );
    assert.equal(
      calls.find(([name]) => name === "list_pages")[1].include_cards,
      undefined,
      "grid without principal omits include_cards",
    );
    assert.ok(mounted[0].host.querySelector(".index-card-placeholder"));
    await mounted.pop().unmount();

    // When list_pages returns inline cards, Grid mode paints them immediately
    // with zero page_cards round-trips.
    window.localStorage.setItem("nteract.pages.view", "grid");
    const inlineCalls = [];
    const inlineTool = async (name, args) => {
      inlineCalls.push([name, args]);
      if (name === "list_pages")
        return {
          pages: [
            { page_id: id(1), title: "Roadmap", content_updated_at: twoDaysAgo },
            { page_id: id(2), title: "Empty" },
          ],
          cards: { [id(1)]: card, [id(2)]: null },
          next_cursor: null,
          principal: "user:me",
        };
      return { principal: "user:me", cards: {} };
    };
    const inlineApp = await mount(
      createElement(Library, libraryProps({ tool: inlineTool, principal: "user:me" })),
    );
    mounted.push(inlineApp);
    await gathered();
    assert.equal(
      inlineCalls.find(([name]) => name === "list_pages")[1].include_cards,
      true,
      "grid mode requests include_cards",
    );
    assert.deepEqual(
      inlineCalls.filter(([name]) => name === "page_cards"),
      [],
      "inline cards skip the second page_cards round-trip",
    );
    const [inlineFirst, inlineSecond] = inlineApp.host.querySelectorAll(".index-card-link");
    assert.equal(inlineFirst.querySelector(".page-card-preview h1").textContent, "Goals");
    assert.ok(inlineSecond.querySelector(".index-card-placeholder"));
    await mounted.pop().unmount();
  } finally {
    // A failed assertion must not leave a grid mounted: its timers would
    // keep the test file running.
    for (const app of mounted) await app.unmount();
    window.localStorage.clear();
  }
});

test("the library refreshes its Last activity times once a minute", async () => {
  const scheduler = new VirtualTimeScheduler();
  scheduler.maxFrames = 0;
  const edited = Date.parse("2026-11-03T17:00:00.000Z");
  const start = edited + 59 * 60 * 1000;
  const clock = new Clock({ now: () => start + scheduler.frame, scheduler });
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        clock,
        tool: async () => ({
          pages: [{ page_id: id(1), title: "Roadmap", updated_at: new Date(edited).toISOString() }],
        }),
      }),
    ),
  );
  const label = () => text(app.host, ".index-cell-updated [aria-hidden=true]")[0];
  assert.equal(label(), "59m");
  await act(() => {
    scheduler.maxFrames += CLOCK_PERIOD_MS;
    scheduler.flush();
  });
  assert.equal(label(), "1h");
  await app.unmount();
  scheduler.maxFrames += 10 * CLOCK_PERIOD_MS;
  scheduler.flush();
  assert.equal(clock.snapshot(), start + CLOCK_PERIOD_MS, "an unmounted screen stops its clock");
});

test("mounting the library never reports a view change; only a typed search does", async () => {
  const changes = [];
  const requests = [];
  const props = libraryProps({
    view: { query: "  road  ", access: "owned", sort: "title", group: "project" },
    tool: async (name, args) =>
      name === "search_pages" ? noBodySearch() : (requests.push(args), { pages: [] }),
    onViewChange: (view, how) => changes.push([view, how]),
  });
  const app = await mount(createElement(Library, props));
  // StrictMode mounts twice; each mount lists the route's own view.
  assert.deepEqual(
    [...new Set(requests.map((args) => JSON.stringify(args)))],
    [JSON.stringify({ limit: 50, query: "road", access: "owned", sort: "title" })],
  );
  assert.deepEqual(changes, [], "a mount never reports a change");
  const input = app.host.querySelector('input[type="search"]');
  await setInput(input, "plan");
  await submitSearch(app.host);
  await settle();
  assert.deepEqual(changes, [
    [
      { query: "plan", access: "owned", sort: "title", projectId: null, group: "project" },
      { replace: true },
    ],
  ]);
  await app.unmount();
  // A remount after a failed Page open lists the latest view and is silent.
  const again = await mount(createElement(Library, { ...props, view: changes[0][0] }));
  assert.equal(again.host.querySelector('input[type="search"]').value, "plan");
  assert.equal(changes.length, 1);
  assert.equal(requests.at(-1).query, "plan");
  await again.unmount();
});

test("a pasted search longer than list_pages allows is cut once, everywhere", async () => {
  const queries = [];
  const changes = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async (name, args) =>
          name === "search_pages" ? noBodySearch() : (queries.push(args.query), { pages: [] }),
        onViewChange: (view) => changes.push(view.query),
      }),
    ),
  );
  const input = app.host.querySelector('input[type="search"]');
  await setInput(input, " " + "z".repeat(300));
  assert.equal(input.value.length, 200, "the box holds what a request may send");
  await submitSearch(app.host);
  await settle();
  assert.equal(queries.at(-1), "z".repeat(199));
  assert.deepEqual(changes, ["z".repeat(199)]);
  await app.unmount();
});

test("a Load more that fails after the screen unmounts reports nothing", async () => {
  const errors = [];
  const next = deferred();
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async (_, args) =>
          args.cursor
            ? next.promise
            : { pages: [{ page_id: id(1), title: "One" }], next_cursor: "next" },
        onError: (message) => errors.push(message),
      }),
    ),
  );
  await click(button(app.host, "Load more Pages"));
  await app.unmount();
  next.reject(new TypeError("Failed to fetch"));
  await settle();
  assert.deepEqual(errors, []);
});

test("an expired cursor reloads the library from its first page instead of offering Try again", async () => {
  const errors = [];
  const cursors = [];
  let expired = false;
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async (_, args) => {
          cursors.push(args.cursor ?? null);
          if (args.cursor && expired)
            throw Object.assign(Error("Invalid cursor; restart from the first page"), {
              status: 400,
              code: "invalid_cursor",
            });
          return { pages: [{ page_id: id(cursors.length), title: "Row" }], next_cursor: "old" };
        },
        onError: (message) => errors.push(message),
      }),
    ),
  );
  expired = true;
  await click(button(app.host, "Load more Pages"));
  await settle();
  assert.deepEqual(cursors.slice(cursors.indexOf("old")), ["old", null]);
  assert.deepEqual(errors, []);
  assert.equal(button(app.host, "Try again"), undefined);
  assert.deepEqual(text(app.host, ".index-row-link"), ["Row"]);
  await app.unmount();
});

test("199 ASCII characters and an emoji, typed or pasted, leave one string everywhere", async () => {
  const ascii = "x".repeat(199);
  for (const [label, steps] of [
    // Typing: the box reaches 199 characters, then the emoji arrives. A
    // browser's maxLength may already have kept only its high surrogate.
    ["typed", [ascii, ascii + "😀"]],
    ["typed past maxLength", [ascii, ascii + "\uD83D"]],
    ["pasted", [ascii + "😀 and more"]],
  ]) {
    const queries = [];
    const changes = [];
    const app = await mount(
      createElement(
        Library,
        libraryProps({
          tool: async (name, args) =>
            name === "search_pages" ? noBodySearch() : (queries.push(args.query), { pages: [] }),
          onViewChange: (view) => changes.push(view.query),
        }),
      ),
    );
    const input = app.host.querySelector('input[type="search"]');
    for (const value of steps) await setInput(input, value);
    assert.equal(input.value, ascii, `${label}: the box drops the emoji whole`);
    await submitSearch(app.host);
    await settle();
    assert.equal(queries.at(-1), ascii, `${label}: the request`);
    assert.deepEqual(changes, [ascii], `${label}: the address`);
    await app.unmount();
  }
});

test("/projects New Project button opens the ProjectCreator dialog", async () => {
  const { host, unmount } = await mount(
    createElement(ProjectsIndex, {
      tool: async () => ({ projects: [], next_cursor: null }),
      onNavigate: () => {},
      onOpenProject: () => {},
    }),
  );
  const createBtn = [...host.querySelectorAll(".library-heading button")].find(
    (b) => b.textContent.trim() === "New Project",
  );
  assert.ok(createBtn, "renders New Project button in /projects heading");
  await click(createBtn);
  for (let i = 0; i < 20 && !document.querySelector('[role="dialog"].container-dialog'); i++)
    await settle();
  const dialog = document.querySelector('[role="dialog"].container-dialog');
  assert.ok(dialog, "clicking New Project on /projects opens the creation dialog");
  await unmount();
  await settle();
});

test("/projects shows every Project as a cover, last active first, and opens one", async () => {
  const opened = [];
  const other = projectId.replace("prj_2", "prj_3");
  const quiet = projectId.replace("prj_2", "prj_4");
  const page = (n, project, at) => ({
    page_id: id(n),
    title: `Page ${n}`,
    project_id: project,
    updated_at: at,
  });
  const calls = [];
  const { host, unmount } = await mount(
    createElement(ProjectsIndex, {
      principal: "user:alice",
      tool: async (name, args) => {
        calls.push([name, args]);
        if (name === "list_projects")
          return {
            projects: [
              { project_id: projectId, title: "Launch", description: "Where the launch lives." },
              { project_id: other, title: "Plain", description: "" },
              { project_id: quiet, title: "Quiet", updated_at: "2026-01-02T00:00:00Z" },
            ],
            next_cursor: null,
          };
        if (name === "list_pages" && !args.project_id)
          return {
            pages: [
              page(1, other, "2026-03-02T00:00:00Z"),
              page(2, projectId, "2026-03-01T00:00:00Z"),
            ],
            next_cursor: null,
          };
        if (name === "list_pages" && args.project_id === other)
          return {
            pages: [page(1, other, "2026-03-02T00:00:00Z"), page(3, other, "2026-02-01T00:00:00Z")],
            next_cursor: null,
            principal: "user:alice",
          };
        if (name === "list_pages" && args.project_id === projectId)
          return { pages: [page(2, projectId, "2026-03-01T00:00:00Z")], next_cursor: "more" };
        // Quiet's answer names another account: it is dropped.
        if (name === "list_pages")
          return { pages: [page(4, quiet, "2026-03-03T00:00:00Z")], principal: "user:bob" };
        return {};
      },
      onNavigate: () => {},
      onOpenProject: (id) => opened.push(id),
      onError: () => {},
      onRetry: (retry) => retry(),
    }),
  );
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(host.querySelector("h1").textContent, "Projects 3 Projects");
  assert.equal(
    host.querySelector(".library-list-heading h1 .library-list-note")?.textContent,
    "3 Projects",
  );
  assert.equal(host.querySelector(".index-back-link").textContent.trim(), "Home");
  // The newest Page among the recent ones orders the covers; Quiet has only
  // its record's own time.
  assert.deepEqual(text(host, ".home-project-title"), ["Plain", "Launch", "Quiet"]);
  assert.deepEqual(text(host, ".home-project-description"), ["Where the launch lives."]);
  // Each cover's own request counts its Pages: exact, a floor, and none.
  assert.deepEqual(text(host, ".home-project-text .home-meta"), ["2 Pages", "1+ Pages"]);
  assert.deepEqual(
    [...host.querySelectorAll(".home-cover")].map((cover) => cover.children.length),
    [2, 1, 0],
  );
  assert.deepEqual(
    calls
      .filter(([name, args]) => name === "list_pages" && args.project_id)
      .map(([, args]) => args),
    [other, projectId, quiet].map((project_id) => ({ project_id, limit: 50 })),
  );
  // A cover is a plain link to the Project's listing; the shell follows it.
  const link = host.querySelector(".home-project-link");
  assert.equal(link.getAttribute("href"), `/?project=${other}`);
  assert.deepEqual(opened, []);
  await unmount();
});

test("a listing that fails reports to the banner, offers Try again, and recovers", async () => {
  let fail = true;
  const errors = [],
    retries = [];
  const { host, unmount } = await mount(
    createElement(ProjectsIndex, {
      tool: async () => {
        if (fail) throw new TypeError("Failed to fetch");
        return { projects: [] };
      },
      onNavigate: () => {},
      onOpenProject: () => {},
      onError: (message) => errors.push(message),
      onRetry: (retry) => (retries.push(true), retry()),
    }),
  );
  assert.deepEqual(errors.at(-1), "Pages can't reach the server. Try again in a moment.");
  assert.equal(host.querySelector("[role=status]"), null);
  fail = false;
  await click([...host.querySelectorAll("button")].find((b) => b.textContent === "Try again"));
  await settle();
  assert.equal(retries.length, 1);
  assert.match(host.textContent, /No Projects yet/);
  await unmount();
});

test("date groups and the Last activity column read the content time, as the sort does", async () => {
  // list_pages orders by content_updated_at || updated_at. A content edit
  // doesn't move updated_at, so this Page's catalog time is September while
  // its last edit was half an hour ago, and it lists first.
  const pages = [
    {
      page_id: id(1),
      title: "Edited today",
      updated_at: new Date(2026, 8, 2, 12).toISOString(),
      content_updated_at: ago(HOUR / 2),
    },
    { page_id: id(2), title: "Renamed today", updated_at: ago(HOUR), content_updated_at: null },
    {
      page_id: id(3),
      title: "Edited this week",
      updated_at: ago(40 * 24 * HOUR),
      content_updated_at: ago(3 * 24 * HOUR),
    },
  ];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: async () => ({ pages, next_cursor: null }),
        view: { group: "date" },
        clock: fixedClock(),
      }),
    ),
  );
  const { host } = app;
  assert.deepEqual(
    [...host.querySelectorAll(".library-group-heading .library-group-label")].map(
      (label) => label.textContent,
    ),
    ["Today", "Previous 7 days"],
    "groups follow the row order: no September between Today and this week",
  );
  assert.deepEqual(text(host, ".index-cell-updated [aria-hidden=true]"), ["30m", "1h", "3d"]);
  assert.match(text(host, ".index-cell-updated .sr-only")[0], /^Last active 30 minutes ago, /);
  await app.unmount();
});

test("choosing what already shows, like the current sort, pushes nothing", async () => {
  const calls = [];
  const views = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: catalogTool(calls),
        clock: fixedClock(),
        onViewChange: (view, how) => views.push([view, how]),
      }),
    ),
  );
  const before = calls.length;
  await pick(app.host, "Sort", "Last activity");
  assert.deepEqual(views, []);
  assert.equal(calls.length, before);
  await app.unmount();
});

test("a new view from Back or Forward applies in place: a grouping alone asks for nothing", async () => {
  const calls = [];
  const views = [];
  let render;
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  const props = libraryProps({
    tool: catalogTool(calls),
    projects: PROJECTS,
    clock: fixedClock(),
    onViewChange: (view, how) => views.push([view, how]),
  });
  render = (view) => act(() => root.render(createElement(Library, { ...props, view })));
  await render({});
  await settle();
  const listed = calls.length;
  const group = groupButton(host, "By Project");
  group.focus();
  // Back to ?group=project: the same rows, grouped.
  await render({ group: "project" });
  await settle();
  assert.equal(calls.length, listed, "no request for a grouping");
  assert.equal(groupButton(host, "By Project").getAttribute("aria-pressed"), "true");
  assert.ok(host.querySelector(".library-group"));
  assert.equal(document.activeElement, group, "focus stays on the control");
  // Back to ?show=shared&q=plan: one request, and the box shows the search.
  await render({ access: "shared", query: "plan" });
  await settle();
  assert.equal(calls.length, listed + 1);
  assert.deepEqual(calls.at(-1), { limit: 50, query: "plan", access: "shared" });
  assert.equal(host.querySelector('input[type="search"]').value, "plan");
  assert.deepEqual(head(host), {
    title: "Search results",
    note: "in Shared with you",
    create: false,
    home: "/",
  });
  assert.deepEqual(views, [], "a view the owner handed in is never reported back");
  await act(() => root.unmount());
});

test("a return visit paints the rows this tab showed, then refreshes them", async () => {
  const cache = new ListingCache();
  const replies = [];
  const tool = (name, args) => {
    const reply = deferred();
    replies.push({ args, ...reply });
    return reply.promise;
  };
  const props = libraryProps({ tool, principal: "alice", cache, clock: fixedClock() });
  const first = await mount(createElement(Library, props));
  assert.match(first.host.textContent, /Loading…/, "a first visit has nothing to paint");
  for (const reply of replies)
    reply.resolve({
      pages: [{ page_id: id(1), title: "Roadmap" }],
      next_cursor: null,
      principal: "alice",
    });
  await settle();
  assert.deepEqual(text(first.host, ".index-row-link"), ["Roadmap"]);
  await first.unmount();

  replies.length = 0;
  const again = await mount(createElement(Library, props));
  assert.deepEqual(text(again.host, ".index-row-link"), ["Roadmap"], "painted from memory");
  assert.doesNotMatch(again.host.textContent, /Loading…/);
  assert.equal(again.host.querySelector(".library-results").getAttribute("aria-busy"), "true");
  assert.ok(replies.length > 0, "and asked for again");
  for (const reply of replies)
    reply.resolve({
      pages: [
        { page_id: id(2), title: "New" },
        { page_id: id(1), title: "Roadmap" },
      ],
      next_cursor: null,
      principal: "alice",
    });
  await settle();
  assert.deepEqual(text(again.host, ".index-row-link"), ["New", "Roadmap"]);
  assert.equal(again.host.querySelector(".library-results").getAttribute("aria-busy"), "false");
  await again.unmount();

  // Another account remembers nothing.
  replies.length = 0;
  const bob = await mount(createElement(Library, { ...props, principal: "bob" }));
  assert.deepEqual(text(bob.host, ".index-row-link"), []);
  assert.match(bob.host.textContent, /Loading…/);
  for (const reply of replies) reply.resolve({ pages: [], next_cursor: null });
  await settle();
  await bob.unmount();
});

test("a page answered for another account shows but is never remembered for this one", async () => {
  // Another window signed in as Bob: the cookie answers for Bob while this
  // tab still believes it is Alice.
  const cache = new ListingCache();
  const answers = [];
  const replies = [];
  const tool = (name, args) => {
    const reply = deferred();
    replies.push({ args, ...reply });
    return reply.promise;
  };
  const props = libraryProps({
    tool,
    principal: "alice",
    cache,
    clock: fixedClock(),
    onAnswer: (answer) => answers.push(answer),
  });
  const first = await mount(createElement(Library, props));
  for (const reply of replies)
    reply.resolve({
      pages: [{ page_id: id(9), title: "Bob's diary" }],
      next_cursor: null,
      principal: "bob",
      quota: { limit: 10, count: 1 },
    });
  await settle();
  assert.deepEqual(text(first.host, ".index-row-link"), ["Bob's diary"]);
  assert.equal(cache.size, 0, "nothing filed under Alice");
  assert.deepEqual(answers.at(-1), { quota: { limit: 10, count: 1 }, principal: "bob" });
  await first.unmount();

  replies.length = 0;
  const again = await mount(createElement(Library, props));
  assert.deepEqual(text(again.host, ".index-row-link"), [], "nothing to paint");
  assert.match(again.host.textContent, /Loading…/);
  // The library leaves before its answer lands: the answer goes nowhere.
  const before = answers.length;
  await again.unmount();
  for (const reply of replies)
    reply.resolve({
      pages: [],
      next_cursor: null,
      principal: "alice",
      quota: { limit: 10, count: 9 },
    });
  await settle();
  assert.equal(answers.length, before, "no quota from a library that left");
});

test("sub-pages render nothing on leaf pages", async () => {
  const { host, unmount } = await mount(
    createElement(SubPages, {
      pageId: id(1),
      principal: "reader",
      onOpen() {},
      onOtherAccount() {},
      async call(name, args) {
        assert.equal(name, "list_pages");
        assert.equal(args.parent_id, id(1));
        return { principal: "reader", pages: [] };
      },
    }),
  );
  try {
    await settle();
    assert.equal(host.innerHTML, "");
  } finally {
    await unmount();
  }
});

test("the Pages line names the Page, lists its Pages in place, and triggers New sub-page", async () => {
  const opened = [];
  let created = 0;
  const { host, unmount } = await mount(
    createElement(SubPages, {
      pageId: id(1),
      title: "Roadmap",
      principal: "reader",
      onOpen(pageId) {
        opened.push(pageId);
      },
      onOtherAccount() {},
      onCreateSubPage() {
        created++;
      },
      async call() {
        return {
          principal: "reader",
          pages: [
            { page_id: id(2), title: "Alpha" },
            { page_id: id(3), title: "Beta" },
            { page_id: id(4), title: "Gamma" },
            { page_id: id(5), title: "Delta" },
            { page_id: id(6), title: "Epsilon" },
            { page_id: id(7), title: "Zeta" },
          ],
        };
      },
    }),
  );
  try {
    await settle();
    const trigger = button(host, "6 Pages in Roadmap");
    assert.ok(trigger);
    // The line is the count and the Page's name: no Page's own link sits on it.
    assert.equal(host.querySelectorAll("a").length, 0);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    await click(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(host.querySelectorAll(".sub-pages-item").length, 6);
    await click(button(host, "New sub-page"));
    assert.equal(created, 1);
    assert.equal(host.querySelector(".sub-pages-popover"), null);
    await click(trigger);
    await click(host.querySelector(".sub-pages-item"));
    assert.deepEqual(opened, [id(2)]);
    assert.equal(host.querySelector(".sub-pages-popover"), null);
  } finally {
    await unmount();
  }
});

test("a Page that holds one Page says so in the singular, and Escape closes its list", async () => {
  const { host, unmount } = await mount(
    createElement(SubPages, {
      pageId: id(1),
      title: "A very long title that the line has to cut",
      principal: "reader",
      onOpen() {},
      onOtherAccount() {},
      async call() {
        return { principal: "reader", pages: [{ page_id: id(2), title: "Alpha" }] };
      },
    }),
  );
  try {
    await settle();
    const trigger = button(host, "1 Page in A very long title that the line has to cut");
    assert.ok(trigger);
    // The title is its own part, so the stylesheet can cut it and keep the count.
    assert.equal(
      trigger.querySelector(".sub-pages-title").textContent,
      "A very long title that the line has to cut",
    );
    await click(trigger);
    assert.ok(host.querySelector(".sub-pages-popover"));
    host.querySelector(".sub-pages-item").focus();
    await act(() =>
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(host.querySelector(".sub-pages-popover"), null);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, trigger);
  } finally {
    await unmount();
  }
});

test("sub-pages check account on each batch and do not render another account's pages", async () => {
  let calls = 0,
    mismatches = 0;
  const { host, unmount } = await mount(
    createElement(SubPages, {
      pageId: id(1),
      principal: "reader",
      onOpen() {},
      onOtherAccount() {
        mismatches++;
      },
      async call(name, args) {
        calls++;
        assert.equal(name, "list_pages");
        assert.equal(args.parent_id, id(1));
        return args.cursor
          ? { principal: "someone-else", pages: [{ page_id: id(2), title: "Private child" }] }
          : { principal: "reader", pages: [], next_cursor: "more" };
      },
    }),
  );
  try {
    await settle();
    assert.ok(calls >= 1);
    await click(button(host, "Pages in Untitled"));
    assert.doesNotMatch(host.textContent, /No sub-pages/);
    await click(button(host, "Load more sub-pages"));
    await settle();
    assert.match(host.querySelector('[role="alert"]').textContent, /account changed/);
    assert.equal(mismatches, 1);
    assert.doesNotMatch(host.textContent, /Private child/);
  } finally {
    await unmount();
  }
});

test("sub-pages that were already listed stay readable while the next batch is offline", async () => {
  const { host, unmount } = await mount(
    createElement(SubPages, {
      pageId: id(1),
      principal: "reader",
      onOpen() {},
      onOtherAccount() {},
      async call(_name, args) {
        if (args.cursor) throw Object.assign(new Error("Unavailable"), { status: 503 });
        return {
          principal: "reader",
          pages: [{ page_id: id(2), title: "A child" }],
          next_cursor: "more",
        };
      },
    }),
  );
  try {
    await settle();
    await click(button(host, "1+ Pages in Untitled"));
    await click(button(host, "Load more sub-pages"));
    await settle();
    assert.ok(host.querySelector('[role="alert"]'));
    assert.equal(host.querySelector(".sub-pages-item").textContent, "A child");
  } finally {
    await unmount();
  }
});

test("sub-pages stay readable with Try again when Load more fails with a 500 or timeout error", async () => {
  for (const error of [
    Object.assign(new Error("Internal server error"), { status: 500 }),
    new Error("Request timed out"),
  ]) {
    const { host, unmount } = await mount(
      createElement(SubPages, {
        pageId: id(1),
        principal: "reader",
        onOpen() {},
        onOtherAccount() {},
        async call(_name, args) {
          if (args.cursor) throw error;
          return {
            principal: "reader",
            pages: [{ page_id: id(2), title: "Loaded child" }],
            next_cursor: "more",
          };
        },
      }),
    );
    try {
      await settle();
      await click(button(host, "1+ Pages in Untitled"));
      await click(button(host, "Load more sub-pages"));
      await settle();
      assert.equal(host.querySelector('[role="alert"]').textContent, error.message);
      assert.equal(host.querySelector(".sub-pages-item").textContent, "Loaded child");
      assert.ok(button(host, "Try again"));
    } finally {
      await unmount();
    }
  }
});

/** search_pages results as the server answers them. */
const bodyHit = (n, extra = {}) => ({
  page_id: id(n),
  title: `Field notes ${n}`,
  url: `http://localhost/p/${id(n)}`,
  source: "owned",
  content_updated_at: ago(2 * HOUR),
  sections: [
    {
      anchor: "birds",
      node_id: `n${n}`,
      heading: "Birds",
      heading_path: ["Survey"],
      snippet: { text: "The heron nested by the reservoir.", marks: [[4, 9]] },
    },
  ],
  ...extra,
});
const bodyAnswer = (results, extra = {}) => ({
  results,
  limit: 10,
  sort: "relevance",
  partial: false,
  indexing: null,
  principal: "user:alice",
  ...extra,
});
/** A library tool: list_pages over `pages` by title, and search_pages from
 * `answer(args)`. Records each call as [operation, args]. */
function searchingTool(calls, answer, pages = []) {
  const listing = catalogTool([], pages);
  return async (name, args) => {
    calls.push([name, args]);
    return name === "search_pages" ? later(() => answer(args)) : listing(name, args);
  };
}
/** Like searchingTool, but records each deferred search_pages reply
 * synchronously and returns its promise directly so tests settle it inside
 * `await settle()` without a setTimeout(0)-vs-setTimeout(0) race under load. */
function deferredSearchingTool(calls, replies, pages = []) {
  const listing = catalogTool([], pages);
  return (name, args) => {
    calls.push([name, args]);
    if (name !== "search_pages") return listing(name, args);
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
}
const searchFor = async (host, value) => {
  await setInput(host.querySelector('input[type="search"]'), value);
  await submitSearch(host);
  await settle();
};
const searches = (calls) => calls.filter(([name]) => name === "search_pages");

test("a search shows matches in Page text above the title matches, and opens a Page at its heading", async () => {
  const calls = [];
  const opened = [];
  const warmed = [];
  const tool = searchingTool(
    calls,
    () =>
      bodyAnswer([
        bodyHit(7),
        bodyHit(8, {
          source: "shared",
          title: "Their survey",
          content_updated_at: null,
          sections: [
            {
              anchor: null,
              node_id: "n0",
              heading: null,
              heading_path: [],
              snippet: {
                text: "A heron and another heron.",
                marks: [
                  [2, 7],
                  [20, 25],
                ],
              },
            },
          ],
        }),
        // Title only: the title listing shows it.
        bodyHit(1, { title: "Heron roadmap", sections: [] }),
      ]),
    [{ page_id: id(1), title: "Heron roadmap", updated_at: ago(HOUR) }],
  );
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool,
        clock: fixedClock(),
        onOpen: (pageId, link) => opened.push([pageId, link]),
        onWarm: () => warmed.push(true),
      }),
    ),
  );
  const { host } = app;
  assert.equal(host.querySelector(".library-text"), null, "no query, no section");
  assert.deepEqual(searches(calls), [], "no query asks nothing");
  await searchFor(host, "heron");
  assert.deepEqual(searches(calls), [["search_pages", { query: "heron", limit: 10 }]]);
  const section = host.querySelector("section.library-text");
  const heading = section.querySelector("h2");
  assert.equal(heading.textContent, "In the text");
  assert.equal(section.getAttribute("aria-labelledby"), heading.id);
  assert.equal(section.getAttribute("data-stale"), "false");
  assert.deepEqual(text(section, ".library-text-title"), ["Field notes 7", "Their survey"]);
  assert.deepEqual(
    [...section.querySelectorAll(".library-text-title")].map((link) => link.getAttribute("href")),
    [`/p/${id(7)}/Field-notes-7`, `/p/${id(8)}/Their-survey`],
  );
  assert.deepEqual(text(section, ".library-text-shared"), ["Shared with you"]);
  assert.deepEqual(
    text(section, ".library-text-meta [aria-hidden=true]"),
    ["2h"],
    "a Page with no content time shows none",
  );
  assert.deepEqual(text(section, ".library-text-trail"), ["Survey › Birds"], "no path, no line");
  assert.deepEqual(text(section, "mark"), ["heron", "heron", "heron"]);
  assert.deepEqual(text(section, ".library-text-snippet"), [
    "The heron nested by the reservoir.",
    "A heron and another heron.",
  ]);
  const matches = [...section.querySelectorAll(".library-text-match")];
  assert.deepEqual(
    matches.map((link) => link.getAttribute("href")),
    [`/p/${id(7)}/Field-notes-7#birds`, `/p/${id(8)}/Their-survey`],
  );
  assert.equal(
    section.querySelector('ul[aria-label="Matches in Field notes 7"] a').textContent,
    "Survey › BirdsThe heron nested by the reservoir.",
    "a match's link is named by its path and snippet",
  );
  // The title match still lists below, once.
  assert.deepEqual(text(host, ".index-row-link"), ["Heron roadmap"]);
  assert.equal(
    section.compareDocumentPosition(host.querySelector(".library-results")) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
    window.Node.DOCUMENT_POSITION_FOLLOWING,
    "the section sits above the rows",
  );

  act(() => matches[0].dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  await click(matches[0]);
  await click(matches[1]);
  await click(section.querySelector(".library-text-title"));
  await click(matches[0], { metaKey: true });
  assert.equal(warmed.length, 1);
  assert.deepEqual(opened, [
    [id(7), { slug: "Field-notes-7", anchor: "birds" }],
    [id(8), { slug: "Their-survey", anchor: null }],
    [id(7), { slug: "Field-notes-7", anchor: null }],
  ]);
  await app.unmount();
});

test("search deduplicates Pages already shown in In the text and labels remaining title hits", async () => {
  const calls = [];
  const openedProjects = [];
  const tool = async (name, args) => {
    calls.push([name, args]);
    if (name === "search_pages") {
      return bodyAnswer([bodyHit(1, { title: "Roadmap" })]);
    }
    return {
      pages: [
        { page_id: id(1), title: "Roadmap", updated_at: "2026-10-12T10:00:00Z" },
        { page_id: id(2), title: "Roadmap 2", updated_at: "2026-10-12T09:00:00Z" },
      ],
      next_cursor: null,
      principal: "user:alice",
    };
  };
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool,
        projects: [
          {
            project_id: projectId,
            title: "Roadmap Hub",
            description: "Launch plans",
            role: "owner",
          },
        ],
        onViewChange: (view) => openedProjects.push(view.projectId),
      }),
    ),
  );
  const { host } = app;
  await searchFor(host, "road");
  assert.deepEqual(text(host, ".library-matching-project-link"), ["Roadmap Hub"]);
  assert.deepEqual(text(host, ".library-matching-project-desc"), ["Launch plans"]);
  assert.deepEqual(text(host, ".library-text-title"), ["Roadmap"]);
  const titlesHeading = host.querySelector(".library-titles-heading");
  assert.equal(titlesHeading.textContent, "In titles");
  const titlesRegion = titlesHeading.closest("section");
  assert.ok(titlesHeading.id);
  assert.equal(titlesRegion.getAttribute("aria-labelledby"), titlesHeading.id);
  assert.ok(titlesRegion.contains(host.querySelector(".index-row-link")));
  assert.deepEqual(
    text(host, ".index-row-link"),
    ["Roadmap 2"],
    "Roadmap already appeared in In the text so it does not duplicate below",
  );
  assert.equal(
    host.querySelector(".library-matching-project-link").getAttribute("href"),
    `/?project=${projectId}`,
  );
  assert.equal(host.querySelector(".library-matching-project button"), null);
  await click(host.querySelector(".library-matching-project-link"));
  await settle();
  assert.equal(openedProjects.at(-1), projectId, "a matching Project leads to its listing");
  assert.equal(head(host).title, "Roadmap Hub");
  assert.equal(host.querySelector('input[type="search"]')?.value ?? "", "", "the search ends");
  await app.unmount();

  // When every title match is already in "In the text", neither "In titles"
  // nor the empty-state message shows; while a newer body search is in flight
  // (stale), rows are not hidden against the previous query's body hits.
  const bodyReplies = [];
  let listedTitle = "Roadmap";
  const staleTool = async (name) => {
    if (name === "search_pages") {
      const next = deferred();
      bodyReplies.push(next);
      return next.promise;
    }
    return {
      pages: [{ page_id: id(1), title: listedTitle, updated_at: "2026-10-12T10:00:00Z" }],
      next_cursor: null,
      principal: "user:alice",
    };
  };
  const dedup = await mount(createElement(Library, libraryProps({ tool: staleTool })));
  await searchFor(dedup.host, "road");
  bodyReplies[0].resolve(bodyAnswer([bodyHit(1, { title: "Roadmap" })]));
  await settle();
  assert.equal(dedup.host.querySelector(".library-titles-heading"), null);
  assert.equal(dedup.host.querySelector(".index-row-link"), null);
  assert.equal(dedup.host.querySelector(".library-empty"), null);

  listedTitle = "Roadmap update";
  await searchFor(dedup.host, "update");
  assert.equal(dedup.host.querySelector(".library-text").getAttribute("data-stale"), "true");
  assert.deepEqual(
    text(dedup.host, ".index-row-link"),
    ["Roadmap update"],
    "stale body hits from the previous query never hide fresh rows",
  );
  bodyReplies[1].resolve(bodyAnswer([]));
  await settle();
  await dedup.unmount();
});

test("a completed empty search shows one caption, and a body match replaces it", async () => {
  const calls = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: searchingTool(calls, (args) =>
          bodyAnswer(args.query === "heron" ? [bodyHit(7)] : []),
        ),
      }),
    ),
  );
  const { host } = app;
  await searchFor(host, "heron");
  assert.ok(host.querySelector(".library-text"));
  assert.equal(host.querySelector(".library-empty"), null, "no “No Pages match” over matches");
  await searchFor(host, "zzz");
  assert.equal(host.querySelector(".library-text"), null);
  assert.equal(host.querySelector(".library-empty").textContent, "No Pages match “zzz”.");
  assert.equal(host.querySelector(".empty-state-art").getAttribute("src"), "/empty-search.webp");
  assert.equal(host.querySelector(".pages-empty").textContent, "No Pages match “zzz”.");
  await app.unmount();
});

test("a deployment without body search is asked once per tab and looks as it always has", async () => {
  const calls = [];
  const memory = new Map();
  const errors = [];
  const tool = async (name, args) => {
    calls.push([name, args]);
    return name === "search_pages" ? noBodySearch() : { pages: [], next_cursor: null };
  };
  const props = libraryProps({
    tool,
    searchMemory: memory,
    onError: (message) => errors.push(message),
  });
  const app = await mount(createElement(Library, props));
  await searchFor(app.host, "heron");
  assert.equal(searches(calls).length, 1);
  assert.equal(memory.get("user:alice"), false);
  assert.equal(app.host.querySelector(".library-text"), null);
  assert.equal(
    app.host.querySelector(".library-state .library-empty").textContent,
    "No Pages match “heron”.",
  );
  await searchFor(app.host, "egret");
  await app.unmount();
  // Another visit in the same tab asks nothing either.
  const again = await mount(createElement(Library, { ...props, view: { query: "osprey" } }));
  await searchFor(again.host, "kestrel");
  assert.equal(searches(calls).length, 1, "one search_pages request for the tab");
  assert.deepEqual(errors, [], "nothing reaches the banner");
  await again.unmount();
});

test("clearing the box takes the section away at once; a newer search dims it until it lands", async () => {
  const calls = [];
  const replies = [];
  const app = await mount(
    createElement(Library, libraryProps({ tool: deferredSearchingTool(calls, replies) })),
  );
  const { host } = app;
  await searchFor(host, "heron");
  replies[0].resolve(bodyAnswer([bodyHit(7)]));
  await settle();
  assert.equal(host.querySelector(".library-text").getAttribute("data-stale"), "false");

  await searchFor(host, "egret");
  const stale = host.querySelector(".library-text");
  assert.equal(stale.getAttribute("data-stale"), "true", "the old matches stay, dimmed");
  assert.equal(stale.getAttribute("aria-busy"), "true");
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7"]);
  // The egret answer takes its place.
  replies[1].resolve(bodyAnswer([bodyHit(8)]));
  await settle();
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 8"]);

  await setInput(host.querySelector('input[type="search"]'), "");
  assert.equal(host.querySelector(".library-text"), null, "gone before the debounce");
  await app.unmount();
});

test("the header scopes typed search only to a known owned Project and lets a failed role load retry", async () => {
  for (const [status, role] of [
    ["loading", null],
    ["failed", null],
    ["ready", "editor"],
    ["ready", "owner"],
  ]) {
    const calls = [];
    const searchBridge = { current: null };
    const retries = [];
    const app = await mount(
      createElement(
        Library,
        libraryProps({
          searchBridge,
          tool: searchingTool(calls, () => bodyAnswer([])),
          projectsStatus: status,
          projects: role ? [{ project_id: projectId, title: "Launch", role }] : [],
          view: { projectId },
          onRefreshProjects: () => retries.push(true),
        }),
      ),
    );
    try {
      if (status === "failed") {
        await click(button(app.host, "Try again"));
        assert.equal(retries.length, 1);
      }
      await act(async () => searchBridge.current.submit("heron"));
      await settle();
      for (const operation of ["list_pages", "search_pages"]) {
        const args = calls.findLast(([name]) => name === operation)?.[1];
        assert.equal(args?.query, "heron", operation);
        assert.equal(args.project_id, role === "owner" ? projectId : undefined, operation);
      }
    } finally {
      await app.unmount();
    }
  }
});

test("a Project filter scopes the text search, and a Project the account doesn't own shows nothing", async () => {
  const calls = [];
  const errors = [];
  const props = libraryProps({
    tool: searchingTool(calls, (args) =>
      args.project_id === prjNotes
        ? Promise.reject(
            Object.assign(Error("No such Project."), {
              status: 404,
              code: "search_scope_unavailable",
            }),
          )
        : bodyAnswer([bodyHit(7)]),
    ),
    projects: PROJECTS,
    view: { query: "heron", projectId },
    onError: (message) => errors.push(message),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(searches(calls).at(-1), [
    "search_pages",
    { query: "heron", limit: 10, project_id: projectId },
  ]);
  assert.ok(host.querySelector(".library-text"));
  await app.rerender(
    createElement(Library, { ...props, view: { query: "heron", projectId: prjNotes } }),
  );
  await settle();
  assert.deepEqual(searches(calls).at(-1)[1], {
    query: "heron",
    limit: 10,
    project_id: prjNotes,
  });
  assert.equal(host.querySelector(".library-text"), null);
  assert.deepEqual(errors, [], "a refused scope is not an error");
  await app.unmount();
});

test("each list asks the server for its own source, and the status lines say what is missing", async () => {
  const calls = [];
  const hits = [bodyHit(7), bodyHit(8, { source: "shared", title: "Their survey" })];
  // search_pages applies `access` as the server does.
  let answer = (args) =>
    bodyAnswer(
      hits.filter((hit) => !args.access || hit.source === args.access),
      { partial: true, indexing: { pending: 1 } },
    );
  const props = libraryProps({ tool: searchingTool(calls, (args) => answer(args)) });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  await searchFor(host, "heron");
  assert.deepEqual(text(host, ".library-text-status"), [
    "Indexing 1 more Page. Some matches may be missing.",
    "Some shared Pages could not be checked.",
  ]);
  assert.deepEqual(
    [...host.querySelectorAll(".library-text-status")].map((line) => line.getAttribute("role")),
    ["status", "status"],
  );
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7", "Their survey"]);
  await app.rerender(
    createElement(Library, { ...props, view: { query: "heron", access: "shared" } }),
  );
  await settle();
  assert.deepEqual(text(host, ".library-text-title"), ["Their survey"]);
  await app.rerender(
    createElement(Library, { ...props, view: { query: "heron", access: "owned" } }),
  );
  await settle();
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7"]);
  assert.deepEqual(
    searches(calls).map(([, args]) => args),
    [
      { query: "heron", limit: 10 },
      { query: "heron", limit: 10, access: "shared" },
      { query: "heron", limit: 10, access: "owned" },
    ],
    "another list is a new request",
  );

  // Pages still indexing show the section before any match does.
  answer = () => bodyAnswer([], { indexing: { pending: 4 } });
  await searchFor(host, "egret");
  assert.deepEqual(text(host, ".library-text-status"), [
    "Indexing 4 more Pages. Some matches may be missing.",
  ]);
  assert.equal(host.querySelector(".library-text-list"), null);
  await app.unmount();
});

test("a tab shows only its own source when the server ignores access", async () => {
  const calls = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        view: { access: "shared" },
        tool: searchingTool(calls, () =>
          bodyAnswer([bodyHit(7), bodyHit(8, { source: "shared", title: "Their survey" })]),
        ),
      }),
    ),
  );
  await searchFor(app.host, "heron");
  assert.deepEqual(searches(calls).at(-1)[1], { query: "heron", limit: 10, access: "shared" });
  assert.deepEqual(text(app.host, ".library-text-title"), ["Their survey"]);
  await app.unmount();
});

test("the library never shows another account's text matches", async () => {
  const calls = [];
  let answeringFor = "user:bob";
  // Set to hold the next answer until the test releases it.
  let held = null;
  const tool = searchingTool(calls, () => {
    const reply = () =>
      bodyAnswer([bodyHit(7, { title: `Notes of ${answeringFor}` })], { principal: answeringFor });
    return held ? held.promise.then(reply) : reply();
  });
  const props = libraryProps({ tool });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  // Another tab signed in as Bob: the server answers for him.
  await searchFor(host, "heron");
  assert.equal(searches(calls).length, 1);
  assert.equal(host.querySelector(".library-text"), null);
  assert.ok(!host.textContent.includes("Notes of user:bob"));

  answeringFor = "user:alice";
  await searchFor(host, "egret");
  assert.deepEqual(text(host, ".library-text-title"), ["Notes of user:alice"]);

  // The library now shows Bob: Alice's section goes in the same render, and
  // his view asks for itself.
  answeringFor = "user:bob";
  held = deferred();
  await app.rerender(createElement(Library, { ...props, principal: "user:bob" }));
  assert.equal(host.querySelector(".library-text"), null);
  held.resolve();
  await settle();
  assert.deepEqual(searches(calls).at(-1)[1], { query: "egret", limit: 10 });
  assert.deepEqual(text(host, ".library-text-title"), ["Notes of user:bob"]);
  await app.unmount();
});

test("a library that doesn't know its account asks no body search until it does", async () => {
  const calls = [];
  const tool = searchingTool(calls, () => bodyAnswer([bodyHit(7)]));
  const props = libraryProps({ tool, principal: null });
  const app = await mount(createElement(Library, props));
  await searchFor(app.host, "heron");
  assert.deepEqual(searches(calls), []);
  assert.equal(app.host.querySelector(".library-text"), null);
  await app.rerender(createElement(Library, { ...props, principal: "user:alice" }));
  await settle();
  assert.deepEqual(searches(calls), [["search_pages", { query: "heron", limit: 10 }]]);
  assert.deepEqual(text(app.host, ".library-text-title"), ["Field notes 7"]);
  await app.unmount();
});

test("fast typing sends one body search to a deployment without it", async () => {
  const calls = [];
  const replies = [];
  const tool = deferredSearchingTool(calls, replies);
  const app = await mount(createElement(Library, libraryProps({ tool })));
  await searchFor(app.host, "her");
  await searchFor(app.host, "heron");
  assert.equal(searches(calls).length, 1, "the newer query waits for the first answer");
  replies[0].reject(
    Object.assign(Error("Body-text search is not available here."), {
      status: 404,
      code: "search_unavailable",
    }),
  );
  await settle();
  await searchFor(app.host, "egret");
  assert.equal(searches(calls).length, 1);
  assert.equal(app.host.querySelector(".library-text"), null);
  await app.unmount();
});

test("fast typing before search is known shows the newest query's matches", async () => {
  const calls = [];
  const replies = [];
  const tool = deferredSearchingTool(calls, replies);
  const app = await mount(createElement(Library, libraryProps({ tool })));
  await searchFor(app.host, "her");
  await searchFor(app.host, "heron");
  replies[0].resolve(bodyAnswer([bodyHit(9, { title: "Her" })]));
  await settle();
  assert.deepEqual(
    searches(calls).map(([, args]) => args.query),
    ["her", "heron"],
  );
  assert.equal(app.host.querySelector(".library-text"), null, "the first answer is not shown");
  replies[1].resolve(bodyAnswer([bodyHit(7)]));
  await settle();
  assert.deepEqual(text(app.host, ".library-text-title"), ["Field notes 7"]);
  await app.unmount();
});

/** A body-search chunk import the test settles: `loads` counts the imports
 * started, and `resolve()` or `reject()` settles the newest one inside act(). */
function heldChunk() {
  const imports = [];
  return {
    load: () => {
      const pending = deferred();
      imports.push(pending);
      return pending.promise;
    },
    get loads() {
      return imports.length;
    },
    resolve: () => act(async () => imports.at(-1).resolve(bodySearchChunk)),
    reject: () =>
      act(async () =>
        imports.at(-1).reject(new TypeError("Failed to fetch dynamically imported module")),
      ),
  };
}

test("the body-search chunk loads on the first listed query, not before", async () => {
  const calls = [];
  const chunk = heldChunk();
  const tool = searchingTool(calls, () => bodyAnswer([bodyHit(7)]));
  const props = libraryProps({ tool, loadBodySearch: chunk.load });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  await app.rerender(createElement(Library, { ...props, view: { access: "owned" } }));
  await settle();
  assert.equal(chunk.loads, 0, "listing without a query loads nothing");
  await searchFor(host, "heron");
  assert.equal(chunk.loads, 1);
  // While it loads, the library looks as it does without body search.
  assert.equal(host.querySelector(".library-text"), null);
  assert.deepEqual(searches(calls), []);
  await chunk.resolve();
  await settle();
  assert.deepEqual(searches(calls), [
    ["search_pages", { query: "heron", limit: 10, access: "owned" }],
  ]);
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7"]);
  await searchFor(host, "egret");
  assert.equal(chunk.loads, 1, "the chunk loads once");
  await app.unmount();
});

test("an account remembered as having no body search never loads the chunk", async () => {
  const calls = [];
  const chunk = heldChunk();
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: searchingTool(calls, () => bodyAnswer([bodyHit(7)])),
        searchMemory: new Map([["user:alice", false]]),
        loadBodySearch: chunk.load,
        view: { query: "heron" },
      }),
    ),
  );
  await searchFor(app.host, "egret");
  assert.equal(chunk.loads, 0);
  assert.deepEqual(searches(calls), []);
  await app.unmount();
});

test("queries listed while the chunk loads ask only the newest once it is in", async () => {
  const calls = [];
  const chunk = heldChunk();
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: searchingTool(calls, (args) => bodyAnswer([bodyHit(args.query === "egret" ? 8 : 7)])),
        loadBodySearch: chunk.load,
      }),
    ),
  );
  const { host } = app;
  await searchFor(host, "heron");
  await searchFor(host, "egret");
  assert.equal(chunk.loads, 1);
  await chunk.resolve();
  await settle();
  assert.deepEqual(searches(calls), [["search_pages", { query: "egret", limit: 10 }]]);
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 8"]);
  await app.unmount();
});

test("an account change while the chunk loads asks for the account shown once it is in", async () => {
  const calls = [];
  const chunk = heldChunk();
  const tool = searchingTool(calls, () =>
    bodyAnswer([bodyHit(7, { title: "Bob's notes" })], { principal: "user:bob" }),
  );
  const props = libraryProps({ tool, loadBodySearch: chunk.load });
  const app = await mount(createElement(Library, props));
  await searchFor(app.host, "heron");
  await app.rerender(createElement(Library, { ...props, principal: "user:bob" }));
  await chunk.resolve();
  await settle();
  assert.deepEqual(searches(calls), [["search_pages", { query: "heron", limit: 10 }]]);
  assert.deepEqual(text(app.host, ".library-text-title"), ["Bob's notes"]);
  await app.unmount();
});

test("a chunk that fails to load shows nothing and loads again at the next query", async () => {
  const calls = [];
  const errors = [];
  const chunk = heldChunk();
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: searchingTool(calls, () => bodyAnswer([bodyHit(7)])),
        loadBodySearch: chunk.load,
        onError: (message) => errors.push(message),
      }),
    ),
  );
  const { host } = app;
  await searchFor(host, "heron");
  await chunk.reject();
  await settle();
  assert.equal(host.querySelector(".library-text"), null);
  assert.deepEqual(searches(calls), []);
  assert.equal(chunk.loads, 1, "a failure alone loads nothing");
  await searchFor(host, "egret");
  assert.equal(chunk.loads, 2);
  await chunk.resolve();
  await settle();
  assert.deepEqual(searches(calls), [["search_pages", { query: "egret", limit: 10 }]]);
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7"]);
  assert.deepEqual(errors, [], "nothing reaches the banner");
  await app.unmount();
});

test("a library that unmounts while the chunk loads asks nothing once it is in", async () => {
  const calls = [];
  const chunk = heldChunk();
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: searchingTool(calls, () => bodyAnswer([bodyHit(7)])),
        loadBodySearch: chunk.load,
      }),
    ),
  );
  await searchFor(app.host, "heron");
  await app.unmount();
  await chunk.resolve();
  await settle();
  assert.deepEqual(searches(calls), []);
});

test("Try again and Enter resubmit both retry a failed body search for the same query", async () => {
  const calls = [];
  let failList = true;
  let failBody = true;
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        view: { query: "heron" },
        tool: async (name, args) => {
          calls.push([name, args]);
          if (name === "search_pages") {
            return later(() => {
              if (failBody) throw new TypeError("Failed to fetch");
              return bodyAnswer([bodyHit(7)]);
            });
          }
          if (failList) throw new TypeError("Failed to fetch");
          return { pages: [], next_cursor: null };
        },
        onRetry: (retry) => retry(),
      }),
    ),
  );
  const { host } = app;
  await settle();
  assert.equal(host.querySelector(".library-text"), null);
  const beforeTryAgain = searches(calls).length;
  assert.ok(beforeTryAgain >= 1);

  // Try again recovers list_pages, while search_pages still fails transiently.
  failList = false;
  await click(button(host, "Try again"));
  await settle();
  const afterTryAgain = searches(calls).length;
  assert.ok(afterTryAgain > beforeTryAgain, "Try again re-runs body search");
  assert.equal(host.querySelector(".library-text"), null);

  // Pressing Enter on the unchanged query retries search_pages and shows hits.
  failBody = false;
  await submitSearch(host);
  await settle();
  assert.ok(searches(calls).length > afterTryAgain, "Enter resubmit re-runs body search");
  assert.deepEqual(text(host, ".library-text-title"), ["Field notes 7"]);
  await app.unmount();
});

const { InboxCount } = await import("./comment-inbox-count.ts");

test("the library refreshes the Inbox count after it paints and on focus, and InboxLink formats the waiting badge", async () => {
  const calls = [];
  let waiting = 3;
  let unavailable = false;
  const tool = async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    calls.push([name, args]);
    if (name === "list_comment_inbox") {
      if (unavailable)
        throw Object.assign(Error("The comment inbox is not available"), {
          status: 404,
          code: "comment_inbox_unavailable",
        });
      // Two more unread threads are on a Page the account never joined: the
      // badge counts only the threads waiting on the person.
      const unread = { total: waiting + 2, shared: 0, waiting, pages: {} };
      return { threads: [], cursor: 1, next_before: null, partial: false, unread };
    }
    return { pages: [], next_cursor: null };
  };
  const opened = [];
  const inboxCount = new InboxCount({ call: tool });
  // The shell binds the count to the signed-in account.
  inboxCount.bind("user:alice");
  const { unmount } = await mount(createElement(Library, libraryProps({ tool, inboxCount })));
  try {
    const asked = () => calls.filter(([name]) => name === "list_comment_inbox");
    assert.equal(calls[0][0], "list_pages", "the count asks after the library's own listing");
    assert.ok(asked().length > 0);
    for (const [, args] of asked()) assert.deepEqual(args, { limit: 1 });
    assert.equal(inboxCount.store.snapshot().waiting, 3);
    const before = asked().length;

    waiting = 0;
    await act(() => window.dispatchEvent(new window.Event("focus")));
    await settle();
    assert.equal(asked().length, before + 1);
    assert.equal(inboxCount.store.snapshot().waiting, 0);

    unavailable = true;
    await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
    await settle();
    assert.equal(inboxCount.store.snapshot().name, "unavailable");
    await act(() => window.dispatchEvent(new window.Event("focus")));
    await settle();
    assert.equal(asked().length, before + 2, "nothing asks again once the inbox is unavailable");
  } finally {
    await unmount();
  }

  const badge = await mount(
    createElement(InboxLink, { waiting: 3, active: true, onOpen: () => opened.push("inbox") }),
  );
  const link = badge.host.querySelector("a.library-inbox");
  assert.equal(link.getAttribute("href"), "/inbox");
  assert.equal(link.getAttribute("aria-current"), "page");
  assert.equal(link.getAttribute("aria-label"), "Inbox, 3 waiting on you");
  assert.equal(link.getAttribute("title"), "Inbox (3 waiting on you)");
  assert.equal(link.textContent.trim(), "3");
  await click(link);
  assert.deepEqual(opened, ["inbox"]);
  await click(link, { metaKey: true });
  assert.deepEqual(opened, ["inbox"], "a modified click stays with the browser");
  await badge.rerender(createElement(InboxLink, { waiting: 0, onOpen: () => {} }));
  assert.equal(badge.host.querySelector("a.library-inbox").getAttribute("aria-label"), "Inbox");
  assert.equal(badge.host.querySelector(".library-inbox-count"), null, "no number at zero");
  await badge.unmount();
});

test("a Project's listing offers New Page, made in that Project, only to its owner and editors", async () => {
  for (const [role, expectsProjectCreate] of [
    ["owner", true],
    ["editor", true],
    ["commenter", false],
    ["viewer", false],
  ]) {
    const created = [];
    const createdIn = [];
    const app = await mount(
      createElement(
        Library,
        libraryProps({
          tool: catalogTool(),
          view: { projectId },
          projects: [
            {
              project_id: projectId,
              title: "Tinker and Inkling Experiments",
              description: "Long description that stays left of the banner actions.",
              role,
            },
          ],
          clock: fixedClock(),
          onCreate: () => created.push("plain"),
          onCreateInProject: (id) => createdIn.push(id),
        }),
      ),
    );
    assert.equal(head(app.host).create, expectsProjectCreate, `role ${role}`);
    if (expectsProjectCreate) {
      await click(
        [...app.host.querySelectorAll(".library-list-heading button")].find(
          (element) => element.textContent.trim() === "New Page",
        ),
      );
      assert.deepEqual(createdIn, [projectId], `role ${role} creates in the Project`);
    }
    assert.deepEqual(created, [], "never a loose Page");
    await app.unmount();
  }
});

test("a Project's listing names its live tables once each, and opens one on its own page", async () => {
  const table = (n) => ({
    table_id: `tbl_${n.toString(16).padStart(32, "0")}`,
    title: n ? `Table ${n}` : "",
  });
  const pages = [
    { page_id: id(1), title: "Evals", project_id: projectId, tables: [0, 1].map(table) },
    { page_id: id(2), title: "Notes", project_id: projectId },
    {
      page_id: id(3),
      title: "Runs",
      project_id: projectId,
      tables: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(table),
    },
  ];
  const opened = [];
  const props = (view) =>
    libraryProps({
      tool: catalogTool([], pages),
      view,
      projects: [{ project_id: projectId, title: "Lab", role: "owner" }],
      clock: fixedClock(),
      onOpen: () => assert.fail("a table opens no Page"),
      onOpenTable: (tableId) => opened.push(tableId),
    });
  const app = await mount(createElement(Library, props({ projectId })));
  const section = () => app.host.querySelector(".library-project-tables");
  const links = () => [...section().querySelectorAll("a")];
  const texts = (link) => [...link.querySelectorAll("span, small")].map((el) => el.textContent);
  assert.equal(section().querySelector("h2").textContent.trim(), "Tables");
  assert.equal(links().length, 8);
  assert.deepEqual(texts(links()[0]), ["Untitled table", "Evals"]);
  assert.deepEqual(texts(links()[1]), ["Table 1", "2 Pages"]);
  assert.equal(links()[1].getAttribute("href"), `/t/${table(1).table_id}`);
  await click(links()[1]);
  assert.deepEqual(opened, [table(1).table_id]);
  const more = section().querySelector("button");
  assert.equal(more.textContent, "2 more tables");
  await click(more);
  assert.equal(links().length, 10);
  await app.unmount();
  const home = await mount(createElement(Library, props({})));
  assert.equal(home.host.querySelector(".library-project-tables"), null);
  await home.unmount();
});

test("the rail lists a Project's tables under its Pages, once each", async () => {
  const table = { table_id: `tbl_${"a".repeat(32)}`, title: "Eval runs" };
  const opened = [];
  const app = await mount(
    createElement(PageRail, {
      state: {
        context: "project",
        key: id(9),
        level: "tree",
        open: true,
        docked: false,
        room: "beside",
      },
      dispatch() {},
      project: { project_id: projectId, title: "Lab" },
      pageId: null,
      tree: {
        pages: [
          { page_id: id(1), title: "Evals", tables: [table] },
          { page_id: id(2), title: "Notes", tables: [table] },
        ],
      },
      projects: [],
      outline: null,
      onOpenPage: () => assert.fail("a table opens no Page"),
      onOpenTable: (tableId) => opened.push(tableId),
      onHome() {},
    }),
  );
  const links = [...app.host.querySelectorAll(".page-rail-group a")];
  assert.deepEqual(
    links.map((link) => [link.getAttribute("href"), link.title]),
    [[`/t/${table.table_id}`, "Eval runs, on 2 Pages"]],
  );
  await click(links[0]);
  assert.deepEqual(opened, [table.table_id]);
  await app.unmount();
});

test("a library without an InboxCount shows no Inbox and asks nothing of it", async () => {
  const calls = [];
  const { host, unmount } = await mount(
    createElement(Library, libraryProps({ tool: catalogTool(calls) })),
  );
  try {
    assert.equal(host.querySelector("a.library-inbox"), null);
    assert.ok(calls.every((args) => !("view" in args)));
  } finally {
    await unmount();
  }
});

const inboxAuthor = (name, driver = "browser", agent) => ({
  principal: "user:" + name.toLowerCase(),
  displayName: name,
  driver,
  ...(agent && { agent }),
});
const inboxThread = (page, thread, fields = {}) => ({
  page_id: id(page),
  title: `Plan ${page}`,
  source: "owned",
  page_truncated: false,
  thread_id: thread,
  status: "open",
  quote: "",
  opening: "Can we ship this week?",
  message_count: 2,
  participating: true,
  actors: [inboxAuthor("Ada")],
  last: {
    message_id: `${thread}-last`,
    created_at: ago(2 * HOUR),
    author: inboxAuthor("Ada"),
    preview: "Friday works.",
  },
  activity_seq: 9,
  unread: true,
  ...fields,
});
const inboxAnswer = (threads, fields = {}) => ({
  threads,
  cursor: 42,
  next_before: null,
  partial: false,
  unread: {
    total: threads.filter((thread) => thread.unread).length,
    shared: 0,
    waiting: threads.filter((thread) => thread.unread && thread.participating).length,
    pages: {},
  },
  principal: "user:alice",
  ...fields,
});
/** Mark all read, whose icon leaves a space before its label. */
const markAllRead = (host) =>
  [...host.querySelectorAll("button")].find(
    (element) => element.textContent.trim() === "Mark all read",
  );
const inboxProps = (overrides) => ({
  principal: "user:alice",
  view: "unread",
  onNavigate: () => {},
  onViewChange: () => {},
  onOpen: () => {},
  onError: () => {},
  ...overrides,
});

test("every completed empty Inbox tab pairs its caption with the tray", async () => {
  for (const [view, caption] of Object.entries(INBOX_EMPTY)) {
    const { host, unmount } = await mount(
      createElement(Inbox, inboxProps({ view, tool: async () => inboxAnswer([]) })),
    );
    try {
      await settle();
      const empty = host.querySelector(".pages-empty");
      assert.equal(empty.querySelector("img").getAttribute("src"), "/empty-unread.webp");
      assert.equal(empty.querySelector(".pages-empty-caption").textContent, caption);
    } finally {
      await unmount();
    }
  }
});

test("the inbox groups threads by Page in the server's order and draws each as the panel's row", async () => {
  const listed = inboxAnswer([
    inboxThread(1, "t1", {
      quote: "the launch date",
      last: {
        message_id: "t1-m3",
        created_at: ago(HOUR),
        author: inboxAuthor("Alice", "kilo", { name: "Reviewer" }),
        preview: "**Done**, moved to Friday.",
      },
      message_count: 3,
    }),
    inboxThread(2, "t2", { page_truncated: true, unread: false }),
    inboxThread(1, "t3", { status: "resolved", unread: false, message_count: 1 }),
  ]);
  const calls = [];
  const tool = async (name, args) => {
    calls.push([name, args]);
    return later(() => listed);
  };
  const counted = [];
  const marked = [];
  const opened = [];
  const { host, unmount } = await mount(
    createElement(
      Inbox,
      inboxProps({
        tool,
        count: { observe: (total) => counted.push(total), unavailable() {} },
        marks: { mark: (mark) => marked.push(mark) },
        onOpen: (pageId, link) => opened.push([pageId, link]),
      }),
    ),
  );
  try {
    await settle();
    for (const call of calls)
      assert.deepEqual(call, ["list_comment_inbox", { view: "unread", limit: 50 }]);
    assert.equal(host.querySelector("h1").textContent, "Inbox");
    assert.equal(host.querySelector(".index-nav [aria-current]"), null);
    assert.deepEqual(text(host, ".inbox-group-heading a"), ["Plan 1", "Plan 2"]);
    assert.deepEqual(
      [...host.querySelectorAll(".inbox-group")].map((group) =>
        [...group.querySelectorAll(".inbox-row")].map((row) => row.getAttribute("href")),
      ),
      [
        [`/p/${id(1)}/Plan-1?thread=t1`, `/p/${id(1)}/Plan-1?thread=t3`],
        [`/p/${id(2)}/Plan-2?thread=t2`],
      ],
    );
    const [first, resolved] = host
      .querySelectorAll(".inbox-group")[0]
      .querySelectorAll(".inbox-row");
    assert.equal(first.querySelector(".thread-row-title").textContent, "Can we ship this week?");
    assert.equal(first.querySelector(".inbox-row-author").textContent, "Reviewer");
    // The panel's byline words for the same author (bylineText).
    assert.equal(
      first.querySelector(".thread-row-preview").textContent,
      "Reviewer via kilo for Alice: Done, moved to Friday.",
    );
    assert.ok(first.querySelector(".comment-avatar-agent"), "an agent's avatar carries its badge");
    assert.equal(first.querySelector(".thread-row-chip-selection").textContent, "the launch date");
    assert.equal(first.querySelector(".inbox-unread-dot").textContent, "Unread");
    assert.equal(first.querySelector(".thread-row-count").textContent, "3 messages");
    assert.equal(resolved.querySelector(".thread-state-resolved").textContent, "Resolved");
    assert.equal(resolved.querySelector(".inbox-unread-dot"), null);
    assert.equal(resolved.querySelector(".thread-row-count").textContent, "1 message");
    assert.deepEqual(text(host, ".inbox-more-threads"), [
      "This Page has more threads. Open the Page",
    ]);
    assert.deepEqual(counted, [1]);
    assert.equal(markAllRead(host).disabled, false);

    await click(first);
    assert.deepEqual(marked, [
      { page_id: id(1), principal: "user:alice", thread_id: "t1", message_id: "t1-m3" },
    ]);
    assert.deepEqual(opened, [[id(1), { slug: "Plan-1", thread: "t1" }]]);
    await click(first, { ctrlKey: true });
    assert.equal(marked.length, 1, "a modified click opens a tab and marks nothing");
  } finally {
    await unmount();
  }
});

test("inbox filters, Load more, Mark all read, a partial answer and the empty states", async () => {
  const calls = [];
  const replies = [];
  const tool = (name, args) => {
    calls.push([name, args]);
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  const views = [];
  const { host, unmount } = await mount(
    createElement(Inbox, inboxProps({ tool, onViewChange: (view) => views.push(view) })),
  );
  try {
    const answer = (value) => act(async () => replies.at(-1).resolve(value));
    await answer(
      inboxAnswer([inboxThread(1, "t1")], { partial: true, next_before: 9, cursor: 77 }),
    );
    await settle();
    const tabs = [...host.querySelectorAll('[role="tab"]')];
    assert.deepEqual(
      tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-selected")]),
      [
        ["For you1", "false"],
        ["Unread1", "true"],
        ["Open", "false"],
        ["Resolved", "false"],
      ],
    );
    assert.equal(
      host.querySelector(".inbox-notice").textContent,
      "Some Pages did not answer.Retry",
    );
    assert.equal(text(host, ".inbox-row").length, 1, "a partial answer keeps its rows");

    await click(button(host, "Load more threads"));
    assert.deepEqual(calls.at(-1), [
      "list_comment_inbox",
      { view: "unread", limit: 50, before: 9 },
    ]);
    await answer(inboxAnswer([inboxThread(2, "t2")]));
    await settle();
    assert.equal(host.querySelectorAll(".inbox-row").length, 2);

    await click(button(host, "Retry"));
    assert.deepEqual(calls.at(-1), ["list_comment_inbox", { view: "unread", limit: 50 }]);
    await answer(inboxAnswer([inboxThread(1, "t1"), inboxThread(2, "t2")], { cursor: 80 }));
    await settle();
    assert.equal(host.querySelector(".inbox-notice"), null);

    await click(markAllRead(host));
    assert.deepEqual(calls.at(-1), [
      "mark_comment_inbox_read",
      { through: 80, view: "unread", expected_principal: "user:alice" },
    ]);
    await answer({ unread: { total: 0, shared: 0, waiting: 0, pages: {} } });
    await settle();
    assert.deepEqual(calls.at(-1), ["list_comment_inbox", { view: "unread", limit: 50 }]);
    await answer(inboxAnswer([]));
    await settle();
    assert.equal(host.querySelector(".inbox-state").textContent, INBOX_EMPTY.unread);
    assert.equal(INBOX_EMPTY.unread, "You're all caught up.");
    assert.equal(markAllRead(host).disabled, true);

    await click(tabs[3]);
    assert.deepEqual(views, ["resolved"]);
    assert.deepEqual(calls.at(-1), ["list_comment_inbox", { view: "resolved", limit: 50 }]);
    assert.equal(tabs[3].getAttribute("aria-selected"), "true");
    await answer(inboxAnswer([]));
    await settle();
    assert.equal(host.querySelector(".inbox-state").textContent, "No resolved threads.");
  } finally {
    await unmount();
  }
});

test("For you lists what the badge counts, marks only those, and points to the other unread threads", async () => {
  const calls = [];
  const replies = [];
  const tool = (name, args) => {
    calls.push([name, args]);
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  const counted = [];
  const views = [];
  const { host, unmount } = await mount(
    createElement(
      Inbox,
      inboxProps({
        tool,
        view: undefined,
        count: { observe: (waiting) => counted.push(waiting), unavailable() {} },
        onViewChange: (view) => views.push(view),
      }),
    ),
  );
  const answer = async (value) => {
    await act(async () => replies.at(-1).resolve(value));
    await settle();
  };
  try {
    assert.ok(calls.length > 0);
    for (const call of calls)
      assert.deepEqual(call, ["list_comment_inbox", { view: "waiting", limit: 50 }]);
    // One thread waits on Alice. Two unread threads are on a Page she owns
    // and never joined: Unread lists them, For you does not.
    const counts = { total: 3, shared: 0, waiting: 1, pages: {} };
    await answer(inboxAnswer([inboxThread(1, "t1")], { cursor: 60, unread: counts }));
    const tabs = [...host.querySelectorAll('[role="tab"]')];
    assert.deepEqual(
      tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-selected")]),
      [
        ["For you1", "true"],
        ["Unread3", "false"],
        ["Open", "false"],
        ["Resolved", "false"],
      ],
    );
    assert.deepEqual(counted, [1], "the badge takes waiting, not total");

    await click(markAllRead(host));
    assert.deepEqual(calls.at(-1), [
      "mark_comment_inbox_read",
      { through: 60, view: "waiting", expected_principal: "user:alice" },
    ]);
    const after = { total: 2, shared: 0, waiting: 0, pages: {} };
    await answer({ unread: after });
    assert.deepEqual(calls.at(-1), ["list_comment_inbox", { view: "waiting", limit: 50 }]);
    await answer(inboxAnswer([], { unread: after }));
    assert.deepEqual(counted, [1, 0, 0]);
    assert.equal(
      host.querySelector(".inbox-state").textContent,
      `${INBOX_EMPTY.waiting} 2 other threads are unread.`,
    );
    assert.equal(INBOX_EMPTY.waiting, "Nothing is waiting on you.");
    assert.equal(markAllRead(host).disabled, true, "nothing For you lists is left to mark");

    const others = host.querySelector(".inbox-other-unread");
    assert.equal(others.getAttribute("href"), "/inbox?view=unread");
    await click(others);
    assert.deepEqual(views, ["unread"]);
    assert.deepEqual(calls.at(-1), ["list_comment_inbox", { view: "unread", limit: 50 }]);
    const owned = (thread) => inboxThread(2, thread, { participating: false });
    await answer(inboxAnswer([owned("o1"), owned("o2")], { unread: after }));
    assert.equal(host.querySelectorAll(".inbox-row").length, 2);
    assert.equal(markAllRead(host).disabled, false, "Unread marks every unread thread");
  } finally {
    await unmount();
  }
});

test("an empty view with a count above zero says its threads are on Pages the account can't open", async () => {
  let view = "waiting";
  // Shared access was revoked: the count still holds the rows, the list
  // leaves them out.
  const hidden = { total: 3, shared: 3, waiting: 2, pages: {} };
  const tool = async () => later(() => inboxAnswer([], { unread: hidden }));
  for (const [shown, count] of [
    ["waiting", 2],
    ["unread", 3],
  ]) {
    view = shown;
    const { host, unmount } = await mount(createElement(Inbox, inboxProps({ tool, view })));
    try {
      await settle();
      assert.equal(host.querySelector(".inbox-state").textContent, unlistedMessage(count));
      assert.equal(markAllRead(host).disabled, false, "Mark all read clears them");
    } finally {
      await unmount();
    }
  }
  assert.equal(
    unlistedMessage(2),
    "2 unread threads are on Pages you can't open now. Mark all read clears them.",
  );
  assert.equal(
    unlistedMessage(1),
    "1 unread thread is on a Page you can't open now. Mark all read clears it.",
  );
});

test("a read-only credential is told where the threads are, not to Mark all read", async () => {
  const hidden = { total: 2, shared: 2, waiting: 2, pages: {} };
  const tool = async () => later(() => inboxAnswer([], { unread: hidden }));
  const { host, unmount } = await mount(
    createElement(Inbox, inboxProps({ tool, view: "waiting", canWrite: false })),
  );
  try {
    await settle();
    assert.equal(
      host.querySelector(".inbox-state").textContent,
      "2 unread threads are on Pages you can't open now.",
    );
    assert.equal(unlistedMessage(2, false), "2 unread threads are on Pages you can't open now.");
    assert.equal(markAllRead(host), undefined);
  } finally {
    await unmount();
  }
});

test("an empty reading a reply arrived during is read again once before it blames access", async () => {
  // 50 threads on Pages Alice can no longer open fill the first page; one
  // older thread on her own Page sits on the second. A reply moves it above
  // the first page's cursor between the two requests, so neither page holds
  // it, and the count says 51.
  const calls = [];
  const counts = { total: 51, shared: 50, waiting: 51, pages: {} };
  const moved = inboxThread(1, "t-own", { activity_seq: 101 });
  let arrivals = 1;
  // A reading starts at each first page answered while still wanted;
  // StrictMode's remount aborts one before it is answered.
  let readings = 0;
  const tool = async (name, args, { signal }) => {
    calls.push(args);
    return later(() => {
      const first = args.before === undefined;
      if (first && !signal.aborted) readings++;
      if (readings === 1)
        return first
          ? inboxAnswer([], { cursor: 100, next_before: 51, unread: counts })
          : inboxAnswer([], { cursor: 101, unread: counts });
      // The catch-up lists the moved thread unless another reply arrives.
      if (arrivals > 1)
        return first
          ? inboxAnswer([], { cursor: 101, next_before: 51, unread: counts })
          : inboxAnswer([], { cursor: 102, unread: counts });
      return first
        ? inboxAnswer([moved], { cursor: 101, next_before: 51, unread: counts })
        : inboxAnswer([], { cursor: 101, unread: counts });
    });
  };
  const blamed = (host) => host.textContent.includes("you can't open now");
  for (const scenario of ["caught up", "busy"]) {
    calls.length = 0;
    readings = 0;
    arrivals = scenario === "busy" ? 2 : 1;
    const { host, unmount } = await mount(
      createElement(Inbox, inboxProps({ tool, view: "waiting" })),
    );
    try {
      for (let step = 0; step < 6; step++) await settle();
      assert.equal(readings, 2, `${scenario}: one catch-up, from the first page`);
      assert.equal(blamed(host), false, `${scenario}: no thread is said to be out of reach`);
      if (scenario === "caught up") {
        assert.deepEqual(text(host, ".inbox-row .thread-row-title"), ["Can we ship this week?"]);
      } else {
        assert.equal(host.querySelector(".inbox-changed span").textContent, INBOX_CHANGED_MESSAGE);
        assert.equal(host.querySelector(".inbox-state"), null, "no empty message either");
      }
    } finally {
      await unmount();
    }
  }
});

test("For you says only that nothing waits when no other thread is unread", async () => {
  const none = { total: 0, shared: 0, waiting: 0, pages: {} };
  const tool = async () => later(() => inboxAnswer([], { unread: none }));
  const { host, unmount } = await mount(
    createElement(Inbox, inboxProps({ tool, view: "waiting" })),
  );
  try {
    await settle();
    assert.equal(host.querySelector(".inbox-state").textContent, INBOX_EMPTY.waiting);
    assert.equal(host.querySelector(".inbox-other-unread"), null);
  } finally {
    await unmount();
  }
});

test("the inbox says when a deployment has none, and offers Retry after a failure", async () => {
  let fail = "unavailable";
  const unavailable = [];
  const tool = async () =>
    later(() => {
      if (fail === "unavailable")
        throw Object.assign(Error("The comment inbox is not available"), {
          status: 404,
          code: "comment_inbox_unavailable",
        });
      if (fail) throw Object.assign(Error("Pages couldn't be reached."), { status: 500 });
      return inboxAnswer([inboxThread(1, "t1")]);
    });
  const first = await mount(
    createElement(
      Inbox,
      inboxProps({ tool, count: { observe() {}, unavailable: (who) => unavailable.push(who) } }),
    ),
  );
  try {
    await settle();
    assert.equal(
      first.host.querySelector(".inbox-state").textContent,
      "The comment inbox is not available here.",
    );
    assert.equal(first.host.querySelector('[role="tablist"]'), null);
    assert.equal(markAllRead(first.host), undefined);
    assert.deepEqual(unavailable, ["user:alice"]);
  } finally {
    await first.unmount();
  }
  fail = "error";
  const second = await mount(createElement(Inbox, inboxProps({ tool })));
  try {
    await settle();
    assert.match(second.host.querySelector(".inbox-failed").textContent, /couldn't be reached/);
    fail = null;
    await click(button(second.host, "Retry"));
    await settle();
    assert.equal(second.host.querySelectorAll(".inbox-row").length, 1);
  } finally {
    await second.unmount();
  }
});

test("a read-only credential offers no Mark all read and marks nothing, but rows still open", async () => {
  const marked = [];
  const opened = [];
  const tool = async () => later(() => inboxAnswer([inboxThread(1, "t1")]));
  const { host, unmount } = await mount(
    createElement(
      Inbox,
      inboxProps({
        tool,
        canWrite: false,
        marks: { mark: (mark) => marked.push(mark) },
        onOpen: (pageId, link) => opened.push([pageId, link]),
      }),
    ),
  );
  try {
    await settle();
    assert.equal(markAllRead(host), undefined);
    await click(host.querySelector(".inbox-row"));
    assert.deepEqual(marked, []);
    assert.deepEqual(opened, [[id(1), { slug: "Plan-1", thread: "t1" }]]);
  } finally {
    await unmount();
  }
});

test("a new filter shows none of the old view's rows, and a failed one shows none at all", async () => {
  const replies = [];
  const tool = () => {
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  const { host, unmount } = await mount(createElement(Inbox, inboxProps({ tool })));
  try {
    await act(async () => replies.at(-1).resolve(inboxAnswer([inboxThread(1, "t1")])));
    await settle();
    assert.equal(host.querySelectorAll(".inbox-row").length, 1);
    const tabs = [...host.querySelectorAll('[role="tab"]')];
    await click(tabs[2]);
    assert.equal(host.querySelectorAll(".inbox-row").length, 0, "nothing while Open loads");
    await act(async () =>
      replies.at(-1).reject(Object.assign(Error("Pages couldn't be reached."), { status: 500 })),
    );
    await settle();
    assert.equal(host.querySelectorAll(".inbox-row").length, 0, "nothing after it fails");
    assert.match(host.querySelector(".inbox-failed").textContent, /couldn't be reached/);
  } finally {
    await unmount();
  }
});

test("the inbox says it is empty only once the whole view was read", async () => {
  const calls = [];
  const replies = [];
  const tool = (name, args) => {
    calls.push([name, args]);
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  const { host, unmount } = await mount(createElement(Inbox, inboxProps({ tool })));
  const answer = async (value) => {
    await act(async () => replies.at(-1).resolve(value));
    await settle();
  };
  const empty = () => host.querySelector(".inbox-state")?.textContent === INBOX_EMPTY.unread;
  try {
    // A partial page with no rows: the notice and Retry, not the empty line.
    await answer(inboxAnswer([], { partial: true }));
    assert.equal(empty(), false);
    assert.equal(
      host.querySelector(".inbox-notice").textContent,
      "Some Pages did not answer.Retry",
    );

    // Pages with no rows and more after them are followed, then wait.
    await click(button(host, "Retry"));
    const asked = calls.length;
    for (let page = 0; page < 4; page++) await answer(inboxAnswer([], { next_before: 90 - page }));
    assert.equal(calls.length, asked + 3, "three pages followed without a click");
    assert.deepEqual(calls.at(-1), [
      "list_comment_inbox",
      { view: "unread", limit: 50, before: 88 },
    ]);
    assert.equal(empty(), false);
    assert.ok(button(host, "Load more threads"));

    // The end of the view with no rows is empty.
    await click(button(host, "Load more threads"));
    await answer(inboxAnswer([]));
    assert.equal(empty(), true);
  } finally {
    await unmount();
  }
});

test("each request the inbox starts goes through onRetry, which clears the banner first", async () => {
  const replies = [];
  const tool = () => {
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  let banner = "";
  const { host, unmount } = await mount(
    createElement(
      Inbox,
      inboxProps({
        tool,
        onError: (message) => (banner = message),
        onRetry: (retry) => {
          banner = "";
          retry();
        },
      }),
    ),
  );
  try {
    await act(async () =>
      replies.at(-1).resolve(inboxAnswer([inboxThread(1, "t1")], { next_before: 9 })),
    );
    await settle();
    await click(button(host, "Load more threads"));
    await act(async () => replies.at(-1).reject(new Error("Offline")));
    await settle();
    assert.equal(banner, "Offline");
    await click(button(host, "Try again"));
    assert.equal(banner, "", "a retry clears the banner");
    await act(async () => replies.at(-1).resolve(inboxAnswer([inboxThread(2, "t2")])));
    await settle();
    banner = "Earlier failure";
    await click(markAllRead(host));
    assert.equal(banner, "", "Mark all read goes through onRetry too");
  } finally {
    await unmount();
  }
});

test("a row without its newest message's id still opens its Page and marks nothing", async () => {
  const marked = [];
  const opened = [];
  const tool = async () =>
    later(() =>
      inboxAnswer([
        inboxThread(1, "t1", { last: { created_at: ago(HOUR), author: inboxAuthor("Ada") } }),
      ]),
    );
  const { host, unmount } = await mount(
    createElement(
      Inbox,
      inboxProps({
        tool,
        marks: { mark: (mark) => marked.push(mark) },
        onOpen: (pageId, link) => opened.push([pageId, link]),
      }),
    ),
  );
  try {
    await settle();
    await click(host.querySelector(".inbox-row"));
    assert.deepEqual(marked, []);
    assert.deepEqual(opened, [[id(1), { slug: "Plan-1", thread: "t1" }]]);
  } finally {
    await unmount();
  }
});

// Home (/): the Library with `home` and the plain view.
const homeProps = (overrides) =>
  libraryProps({
    home: true,
    projects: PROJECTS,
    clock: fixedClock(),
    onHome: () => {},
    ...overrides,
  });
const homeTitles = (host, selector) =>
  [...host.querySelectorAll(selector)].map((element) => element.textContent);
/** Home's entries as drawn: each Project's and Page's name, in order. */
const homeNames = (host) =>
  homeTitles(host, ".home .home-project-title, .home .index-card-title, .home .index-row-link");
/** Home's list rows: the name, where it leads, and the line under it. */
const homeRows = (host) =>
  [...host.querySelectorAll(".home li.index-row")].map((row) => [
    row.querySelector(".index-row-link").textContent,
    row.querySelector(".index-row-link").getAttribute("href"),
    row.querySelector(".index-row-detail")?.textContent ?? null,
  ]);
test("Home is one list of Projects and loose Pages by last activity, as a grid or as rows", async () => {
  window.localStorage.removeItem(DISPLAY_KEY);
  const calls = [];
  const app = await mount(createElement(Library, homeProps({ tool: catalogTool(calls) })));
  const { host } = app;
  try {
    const lists = calls.filter((args) => args.limit);
    assert.equal(lists.length, 2, "StrictMode's two loads: one list_pages for the whole screen");
    assert.ok(
      lists.every((args) => args.include_cards === true),
      "the grid's previews ride on the listing",
    );
    assert.deepEqual(head(host), {
      title: "Home",
      note: "2 Projects · 1 Loose Page",
      create: true,
      home: null,
    });
    assert.equal(host.querySelector("a.index-back-link"), null, "Home has no way back to itself");
    // Launch's newest Page was active an hour ago, the loose Page three days
    // ago, Notes' only Page in September. A shared Page and a Page in a
    // Project are no entry of Home.
    assert.deepEqual(homeTitles(host, ".home h2"), ["Today", "Previous 7 days", "September 2026"]);
    assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
    assert.equal(host.querySelectorAll(".home ul.index-grid").length, 3, "the grid is the default");
    assert.equal(window.localStorage.getItem(DISPLAY_KEY), null);
    assert.deepEqual(
      [...host.querySelectorAll(".home .home-cover")].map((cover) => cover.children.length),
      [2, 1],
      "a Project is its cover",
    );
    assert.deepEqual(homeTitles(host, ".home .home-meta"), ["2 Pages · 2 updated today", "1 Page"]);
    assert.equal(sortButtons(host).length, 2, "the sort switch");
    assert.equal(host.querySelector('[role="group"][aria-label="Group by"]'), null);
    for (const gone of [".home-recent", ".home-loose", ".home-rows", ".home-projects"])
      assert.equal(host.querySelector(gone), null, gone);

    await click(button(host, "List view"));
    assert.equal(window.localStorage.getItem(DISPLAY_KEY), "list", "the choice is remembered");
    assert.equal(host.querySelector(".home .index-grid"), null);
    assert.deepEqual(homeRows(host), [
      ["Launch", `/?project=${projectId}`, "2 Pages · 2 updated today"],
      ["Loose notes", `/p/${id(3)}/Loose-notes`, null],
      ["Notes", `/?project=${prjNotes}`, "1 Page"],
    ]);
    assert.equal(host.querySelectorAll(".home .home-project-icon").length, 2, "a folder each");
    assert.deepEqual(homeTitles(host, ".home .index-columns span"), ["Name", "Last activity"]);
  } finally {
    window.localStorage.removeItem(DISPLAY_KEY);
    await app.unmount();
  }
});

test("Home honours the remembered display, sorts by title in place, and steps into a Project", async () => {
  window.localStorage.setItem(DISPLAY_KEY, "list");
  const views = [];
  const calls = [];
  const app = await mount(
    createElement(
      Library,
      homeProps({ tool: catalogTool(calls), onViewChange: (view, how) => views.push([view, how]) }),
    ),
  );
  const { host } = app;
  try {
    assert.equal(calls[0].include_cards, undefined, "rows ask for no cards");
    assert.ok(host.querySelector(".home ul.index-page-list"));
    await click(sortButtons(host).find((element) => element.textContent === "Title"));
    await settle();
    assert.ok(host.querySelector("main.library-home"), "a sort is still Home");
    assert.equal(views.at(-1)[0].sort, "title");
    assert.deepEqual(homeTitles(host, ".home h2"), [], "one list, no date headings");
    assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
    assert.equal(host.querySelector(".home ul").getAttribute("aria-label"), "Projects and Pages");

    await click(host.querySelector(".home .index-row-link"));
    await settle();
    assert.equal(views.at(-1)[0].projectId, projectId);
    assert.deepEqual(views.at(-1)[1], { replace: false }, "stepping in pushes a history entry");
    assert.equal(calls.at(-1).project_id, projectId);
    assert.equal(host.querySelector("main.library-home"), null);
    assert.equal(head(host).title, "Launch");
    assert.equal(head(host).home, "/", "the listing's crumb leads back to Home");
    assert.deepEqual(text(host, ".index-row-link"), ["Launch", "Roadmap"]);
  } finally {
    window.localStorage.removeItem(DISPLAY_KEY);
    await app.unmount();
  }
});

test("a search, a shared list or a Project at / shows the list in place of Home", async () => {
  const props = homeProps({ tool: catalogTool() });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.ok(host.querySelector("main.library-home"));
  for (const view of [{ access: "shared" }, { projectId }, { query: "road" }]) {
    await app.rerender(createElement(Library, { ...props, view }));
    await settle();
    assert.equal(host.querySelector("main.library-home"), null, JSON.stringify(view));
    // A Project's listing draws its Pages as Home does, and no Projects.
    assert.equal(!!host.querySelector(".home"), !!view.projectId, JSON.stringify(view));
    assert.equal(host.querySelector(".home .home-project-icon"), null, JSON.stringify(view));
    assert.equal(head(host).home, "/", `${JSON.stringify(view)}: the list's head leads Home`);
  }
  for (const view of [{}, { sort: "title" }]) {
    await app.rerender(createElement(Library, { ...props, view }));
    await settle();
    assert.ok(host.querySelector("main.library-home .home"), `${JSON.stringify(view)} is Home`);
  }
  await app.unmount();
});

test("Home with Projects and no Pages shows the Projects; with neither, the empty state", async () => {
  window.localStorage.removeItem(DISPLAY_KEY);
  const none = async (name) =>
    name === "search_pages" ? noBodySearch() : { pages: [], next_cursor: null };
  const withProjects = await mount(createElement(Library, homeProps({ tool: none })));
  assert.deepEqual(homeNames(withProjects.host), ["Launch", "Notes"]);
  assert.deepEqual(homeTitles(withProjects.host, ".home .home-meta"), ["0 Pages", "0 Pages"]);
  assert.equal(head(withProjects.host).note, "2 Projects");
  await withProjects.unmount();
  const empty = await mount(createElement(Library, homeProps({ tool: none, projects: [] })));
  assert.equal(empty.host.querySelector(".home"), null, "no empty list");
  assert.ok(empty.host.querySelector("main.library-home"));
  assert.ok(
    [...empty.host.querySelectorAll("button")].some(
      (element) => element.textContent.trim() === "New Page",
    ),
  );
  await empty.unmount();
});

test("Home counts Pages from the server, and claims none it was not given", async () => {
  window.localStorage.removeItem(DISPLAY_KEY);
  let counted = false;
  const more = async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    if (name === "page_cards") return { cards: {} };
    return args.cursor
      ? { pages: [{ page_id: id(9), title: "Tail", project_id: prjNotes }], next_cursor: null }
      : {
          pages: CATALOG,
          next_cursor: "next",
          principal: "user:counted",
          ...(counted && { loose_count: 81 }),
        };
  };
  const unknown = await mount(createElement(Library, homeProps({ tool: more })));
  // More rows could load: a Project's count is unknown, the loose count a floor.
  // Rows older than today have loaded, so today's count is whole.
  assert.deepEqual(homeTitles(unknown.host, ".home .home-meta"), ["2 updated today"]);
  assert.equal(head(unknown.host).note, "2 Projects · 1+ Loose Pages");
  assert.ok(button(unknown.host, "Load more Pages"), "Home loads the rest of the listing");
  await unknown.unmount();

  counted = true;
  const projects = PROJECTS.map((project, index) => ({ ...project, page_count: [120, 1][index] }));
  const app = await mount(
    createElement(Library, homeProps({ tool: more, projects, principal: "user:counted" })),
  );
  assert.deepEqual(homeTitles(app.host, ".home .home-meta"), [
    "120 Pages · 2 updated today",
    "1 Page",
  ]);
  assert.equal(head(app.host).note, "2 Projects · 81 Loose Pages");
  await app.unmount();
});

test("Home never draws rows another view left while its own first page loads", async () => {
  const answer = deferred();
  let hold = false;
  const tool = async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    if (name === "page_cards") return { cards: {} };
    if (hold && !args.access) await answer.promise;
    return {
      pages: CATALOG.filter((page) => !args.access || page.shared === true),
      next_cursor: null,
    };
  };
  // The listing's memory of the plain view would paint it at once; this
  // library has none, as a tab that opened on Shared with you has none.
  const props = homeProps({ tool, view: { access: "shared" } });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(
    [...host.querySelectorAll(".index-row-link, .index-card-title")].map(
      (link) => link.textContent,
    ),
    ["Their plan"],
  );
  hold = true;
  await app.rerender(createElement(Library, { ...props, view: {} }));
  await settle();
  assert.ok(host.querySelector("main.library-home"), "the address is Home's");
  assert.deepEqual(homeNames(host), [], "the shared rows are not Home's");
  assert.equal(host.querySelector(".index-row-link, .index-card-title"), null, "nor a list's");
  assert.ok(host.querySelector('[role="status"]'), "a skeleton holds the place");
  answer.resolve();
  await settle();
  assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
  await app.unmount();
});

test("Back to Home reads owned Projects even when the library mounted on a Pages search", async () => {
  const cache = new ListingCache({
    device: {
      read: async (_principal, home) => (home ? { rows: [], projects: PROJECTS, cards: [] } : null),
      write() {},
      writeCards() {},
    },
  });
  const answer = deferred();
  const props = homeProps({
    cache,
    projects: [],
    projectsStatus: "loading",
    tool: async (name, args) => {
      if (name === "search_pages") return noBodySearch();
      if (name === "page_cards") return { cards: {} };
      if (args.query) return { pages: CATALOG, next_cursor: null };
      return answer.promise;
    },
  });
  const app = await mount(
    createElement(Library, { ...props, home: false, view: { query: "notes" } }),
  );
  try {
    await app.rerender(createElement(Library, { ...props, view: {} }));
    await settle();
    assert.deepEqual(homeNames(app.host), ["Launch", "Notes"]);
  } finally {
    await app.unmount();
    answer.resolve({ pages: [], next_cursor: null });
  }
});

for (const end of ["pointercancel", "dragstart", "blur", "pointermove"]) {
  test(`Home releases the pressed order on ${end}`, async () => {
    const props = homeProps({ tool: catalogTool() });
    const app = await mount(createElement(Library, props));
    const { host } = app;
    const pointer = (name, buttons) =>
      Object.assign(new window.MouseEvent(name, { bubbles: true, buttons }), {
        pointerId: 1,
        isPrimary: true,
      });
    const note = head(host).note;
    await act(() => host.querySelector(".home a").dispatchEvent(pointer("pointerdown", 1)));
    await app.rerender(createElement(Library, { ...props, projects: [PROJECTS[0]] }));
    assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
    assert.equal(head(host).note, note);
    // With no pointerup in this window, returning with no buttons down
    // must also release the order.
    await act(() => window.dispatchEvent(pointer(end, 0)));
    assert.deepEqual(homeNames(host), ["Launch", "Loose notes"]);
    await app.unmount();
  });
}

for (const first of ["projects", "pages", "failure"]) {
  test(`Home restores the mixed listing immediately and accepts ${first} first`, async () => {
    const answer = deferred();
    const cache = new ListingCache({
      device: {
        read: async () => ({
          rows: CATALOG.filter((row) => !row.shared),
          projects: PROJECTS,
          looseCount: 87,
        }),
        write() {},
        writeCards() {},
      },
    });
    const props = homeProps({
      cache,
      tool: (name) => (name === "list_pages" ? answer.promise : Promise.resolve({ cards: {} })),
      projects: [],
      projectsStatus: "loading",
    });
    const app = await mount(createElement(Library, props));
    const { host } = app;
    assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
    assert.equal(head(host).note, "2 Projects · 87 Loose Pages");
    const pages = async () => {
      await act(() =>
        answer.resolve({
          pages: CATALOG,
          principal: props.principal,
          loose_count: 88,
          next_cursor: "more",
        }),
      );
      await settle();
    };
    const projects = async () => {
      await app.rerender(
        createElement(Library, {
          ...props,
          projects: first === "failure" ? [] : [PROJECTS[0]],
          projectsStatus: first === "failure" ? "failed" : "ready",
        }),
      );
      await settle();
    };
    if (first === "pages") {
      await pages();
      assert.equal(head(host).note, "2 Projects · 88 Loose Pages");
      await projects();
    } else {
      await projects();
      assert.equal(
        head(host).note,
        first === "failure" ? "87 Loose Pages" : "1 Project · 87 Loose Pages",
      );
      await pages();
    }
    assert.deepEqual(
      homeNames(host),
      first === "failure" ? ["Loose notes"] : ["Launch", "Loose notes"],
    );
    assert.equal(
      head(host).note,
      first === "failure" ? "88 Loose Pages" : "1 Project · 88 Loose Pages",
    );
    assert.equal(!!host.querySelector('[role="alert"]'), first === "failure");
    await app.unmount();
  });
}

test("Home draws its loose Pages at once, and the Projects join when list_projects answers", async () => {
  const props = homeProps({ tool: catalogTool(), projects: [], projectsStatus: "loading" });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(homeNames(host), ["Loose notes"], "no skeleton over rows that are known");
  assert.equal(head(host).title, "Home");
  await app.rerender(
    createElement(Library, { ...props, projects: PROJECTS, projectsStatus: "ready" }),
  );
  await settle();
  assert.deepEqual(homeNames(host), ["Launch", "Loose notes", "Notes"]);
  await app.unmount();
});

test("Home holds a skeleton while every loaded row is in a Project list_projects has not named", async () => {
  const placed = CATALOG.filter((page) => page.project_id);
  const props = homeProps({
    tool: catalogTool([], placed),
    projects: [],
    projectsStatus: "loading",
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.equal(host.querySelector(".home"), null);
  assert.ok(host.querySelector(".index-status"), "a skeleton holds the place");
  assert.doesNotMatch(host.textContent, /of your own yet/);
  await app.rerender(
    createElement(Library, { ...props, projects: PROJECTS, projectsStatus: "ready" }),
  );
  await settle();
  assert.deepEqual(homeNames(host), ["Launch", "Notes"]);
  await app.unmount();
});

test("a failed list_projects says so above Home's loose Pages, with another try", async () => {
  const retried = [];
  const props = homeProps({
    tool: catalogTool(),
    projects: [],
    projectsStatus: "failed",
    onRetry: (retry) => retry(),
    onRefreshProjects: () => retried.push("projects"),
  });
  const app = await mount(createElement(Library, props));
  const { host } = app;
  assert.deepEqual(homeNames(host), ["Loose notes"], "the loose Pages still show");
  const alert = host.querySelector('[role="alert"]');
  assert.match(alert.textContent, /Your Projects didn’t load\./);
  assert.doesNotMatch(host.textContent, /of your own yet/);
  await click(button(alert, "Try again"));
  assert.deepEqual(retried, ["projects"]);
  await app.unmount();
});

/** list_pages over `pages` with a `loose_count`, as the server answers it. */
const countedTool =
  (pages, looseCount, calls = []) =>
  async (name, args) => {
    if (name === "search_pages") return noBodySearch();
    if (name === "page_cards") return { cards: {} };
    calls.push(args);
    return {
      pages:
        args.project_id === "none"
          ? pages.filter((page) => !page.project_id && !page.shared)
          : pages,
      next_cursor: null,
      loose_count: looseCount,
      principal: "user:alice",
    };
  };

test("Home with Pages and no Projects lists the loose Pages", async () => {
  const pages = Array.from({ length: 7 }, (_, n) => ({
    page_id: id(n + 1),
    title: `Draft ${n + 1}`,
    updated_at: ago((n + 1) * HOUR),
  }));
  const app = await mount(
    createElement(Library, homeProps({ tool: countedTool(pages, 30), projects: [] })),
  );
  const { host } = app;
  assert.equal(host.querySelector(".home .home-project"), null, "no covers");
  assert.equal(head(host).note, "30 Loose Pages");
  assert.deepEqual(
    homeNames(host),
    pages.map((page) => page.title),
  );
  await app.unmount();
});

test("Home with only other people's Pages says where they are, once nothing more could load", async () => {
  const theirs = [{ page_id: id(2), title: "Their plan", shared: true, updated_at: ago(HOUR) }];
  const app = await mount(
    createElement(Library, homeProps({ tool: catalogTool([], theirs), projects: [] })),
  );
  const { host } = app;
  assert.equal(host.querySelector(".home"), null);
  assert.match(host.querySelector("main.library-home").textContent, /of your own yet/);
  assert.match(host.querySelector("main.library-home").textContent, /Shared with you/);
  assert.equal(head(host).title, "Home");
  await app.unmount();

  // More rows could load: the account's own Pages may be among them.
  const partial = async (name) =>
    name === "search_pages"
      ? noBodySearch()
      : name === "page_cards"
        ? { cards: {} }
        : { pages: theirs, next_cursor: "next" };
  const more = await mount(createElement(Library, homeProps({ tool: partial, projects: [] })));
  assert.doesNotMatch(more.host.textContent, /of your own yet/);
  assert.ok(button(more.host, "Load more Pages"), "the rest of the listing is offered");
  assert.equal(head(more.host).title, "Home");
  await more.unmount();

  // Every row has loaded, and list_projects failed: the Projects are unknown.
  const failed = await mount(
    createElement(
      Library,
      homeProps({ tool: catalogTool([], theirs), projects: [], projectsStatus: "failed" }),
    ),
  );
  assert.doesNotMatch(failed.host.textContent, /of your own yet/);
  assert.match(
    failed.host.querySelector('[role="alert"]').textContent,
    /Your Projects didn’t load/,
  );
  await failed.unmount();
});

test("the Loose Pages view lists project_id none as a grid under its own head", async () => {
  const calls = [];
  const views = [];
  const went = [];
  const app = await mount(
    createElement(
      Library,
      libraryProps({
        tool: countedTool(CATALOG, 1, calls),
        projects: PROJECTS,
        view: { projectId: "none" },
        onViewChange: (view) => views.push(view),
        onHome: () => went.push("home"),
        onCreate: () => went.push("create"),
      }),
    ),
  );
  const { host } = app;
  assert.ok(calls.every((args) => args.project_id === "none" && args.access === "owned"));
  // The first request already asks for the grid's cards.
  assert.equal(calls[0].include_cards, true);
  // A grid whatever display the browser remembers, in the sort's order.
  assert.deepEqual(
    [...host.querySelectorAll(".index-card-title")].map((title) => title.textContent),
    ["Loose notes"],
  );
  assert.equal(host.querySelector(".index-row-link"), null);
  assert.deepEqual(text(host, "h1"), ["Loose Pages 1 Page"]);
  assert.deepEqual(head(host), { title: "Loose Pages", note: "1 Page", create: true, home: "/" });
  // None of the library's chrome: tabs, Project bar, grouping, display.
  for (const gone of [
    ".library-tab",
    ".home-lists",
    '[aria-label="Group by"]',
    ".library-project-banner",
    ".library-display",
  ])
    assert.equal(host.querySelector(gone), null, gone);
  assert.deepEqual(text(host, ".library-options button"), ["Last activity", "Title"], "Sort alone");
  await click(host.querySelector(".index-back-link"));
  await click(host.querySelector(".library-list-heading .library-list-create"));
  assert.deepEqual(went, ["home", "create"]);
  assert.deepEqual(views, [], "nothing here changes the view");
  await app.unmount();
});

test("Home takes the Loose Pages count only from its own account's answer", async () => {
  let answering = "user:mallory";
  const tool = async (name) => {
    if (name === "search_pages") return noBodySearch();
    if (name === "page_cards") return { cards: {} };
    return { pages: CATALOG, next_cursor: null, loose_count: 212, principal: answering };
  };
  const app = await mount(createElement(Library, homeProps({ tool })));
  const { host } = app;
  assert.equal(
    head(host).note,
    "2 Projects · 1 Loose Page",
    "another account's count is not shown; the loaded rows are counted",
  );
  await app.unmount();
  answering = "user:alice";
  const own = await mount(createElement(Library, homeProps({ tool })));
  assert.equal(head(own.host).note, "2 Projects · 212 Loose Pages");
  await own.unmount();
});

test("All Pages omits group, sort and display controls while Get started is shown", async () => {
  let holdRecheck = false;
  let pendingRecheck = null;
  const tool = async (name) => {
    if (name === "search_pages") return noBodySearch();
    if (name === "page_cards") return { cards: {} };
    if (name === "list_pages" && holdRecheck) {
      holdRecheck = false;
      return new Promise((resolve) => {
        pendingRecheck = resolve;
      });
    }
    return { pages: [], next_cursor: null, principal: "user:alice" };
  };
  const base = libraryProps({ tool, onStarter: async () => {} });
  const app = await mount(createElement(Library, base));
  assert.equal(
    app.host.querySelector(".library-options"),
    null,
    "no filter/sort/display controls over Get started",
  );
  // A tab-return recheck keeps Get started steady and never flashes controls.
  holdRecheck = true;
  await act(async () => {
    window.dispatchEvent(new window.Event("blur"));
    window.dispatchEvent(new window.Event("focus"));
  });
  await settle();
  assert.ok(pendingRecheck, "blur+focus triggers a background recheck");
  assert.equal(
    app.host.querySelector(".library-options"),
    null,
    "controls stay absent during background recheck",
  );
  pendingRecheck({ pages: [], next_cursor: null, principal: "user:alice" });
  await settle();
  // A search leaves Get started and restores the list's sort/display controls.
  await app.rerender(createElement(Library, { ...base, view: { query: "notes" } }));
  await settle();
  assert.ok(app.host.querySelector(".library-options"), "controls return during search");
  // Clearing search returns to Get started and removes the controls again.
  await app.rerender(createElement(Library, base));
  await settle();
  assert.equal(app.host.querySelector(".library-options"), null, "controls vanish again");
  await app.unmount();
});

test("a local copy holds back Get started only when the list shows it", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    return Response.json([{ id: "weekly" }]);
  });
  const synced = {
    page_id: id(90),
    title: "Trashed plan",
    pending: false,
    registered: true,
    owned: true,
  };
  const revoked = { ...synced, title: "Their plan", pending: true, owned: false };
  const draft = { ...synced, title: "Draft", pending: true, registered: false };
  for (const [props, screen] of [
    [homeProps, "Home"],
    [libraryProps, "All Pages"],
  ])
    for (const [copy, shown] of [
      [synced, false],
      [revoked, false],
      [draft, true],
    ]) {
      asked.length = 0;
      const app = await mount(
        createElement(
          Library,
          props({
            tool: catalogTool([], []),
            projects: [],
            drafts: [copy],
            onStarter: async () => {},
          }),
        ),
      );
      await settle();
      const at = `${copy.title} on ${screen}`;
      assert.equal(app.host.textContent.includes(copy.title), shown, at);
      assert.equal(!!app.host.querySelector(".get-started"), !shown, at);
      assert.equal(asked.includes("/api/starters"), !shown, at);
      assert.equal(app.host.querySelector(".library-empty"), null, at);
      await app.unmount();
    }
});

const NONE = { pages: [], next_cursor: null, principal: "user:alice" };
for (const [screen, base] of [
  ["Home", (props) => homeProps({ projects: [], ...props })],
  ["All Pages", libraryProps],
]) {
  test(`${screen}, empty, holds its skeleton until Projects answer and offers a failed request again`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json([{ id: "weekly" }]));
    const asked = [];
    const props = base({
      tool: async () => NONE,
      onRefreshProjects: (options) => asked.push(options ?? {}),
    });
    const show = (more) => createElement(Library, { ...props, ...more });
    const app = await mount(show({ projectsStatus: "idle" }));
    const { host } = app;
    const parts = () => ({
      skeleton: !!host.querySelector(".library-body .nb-skeleton"),
      failed: /Your Projects didn’t load\./.test(host.textContent),
      line: !!host.querySelector(".library-empty"),
      started: !!host.querySelector(".get-started"),
    });
    const none = { skeleton: false, failed: false, line: false, started: false };
    assert.deepEqual(parts(), { ...none, skeleton: true }, "nothing asked yet");
    await app.rerender(show({ projectsStatus: "loading" }));
    assert.deepEqual(parts(), { ...none, skeleton: true });
    await app.rerender(show({ projectsStatus: "failed" }));
    assert.deepEqual(parts(), { ...none, failed: true });
    button(host, "Try again").focus();
    await click(button(host, "Try again"));
    assert.deepEqual(asked, [{}]);
    await app.rerender(show({ projectsStatus: "loading" }));
    assert.deepEqual(parts(), { ...none, skeleton: true }, "the retry is in flight");
    const focused = () => document.activeElement?.tagName;
    assert.equal(focused(), "H1", "focus moves to the heading");
    await app.rerender(show({ onStarter: async () => {} }));
    await settle();
    assert.equal(parts().started, true);
    assert.equal(parts().line, false);
    assert.equal(focused(), "H1", "and stays there through the answer");
    await app.unmount();
  });
}

// Get started draws as soon as its gate opens, so one early render would flash
// it over a reload. The observer sees every commit, not just the settled ones.
for (const [screen, base] of [
  ["Home", homeProps],
  ["All Pages", libraryProps],
])
  for (const [holds, pages, projects] of [
    ["Projects and no Pages", [], PROJECTS],
    ["Pages and no Projects", CATALOG, []],
    ["both", CATALOG, PROJECTS],
  ])
    for (const first of ["list_pages", "list_projects"])
      test(`reloading ${screen} with ${holds} never shows Get started when ${first} answers first`, async (t) => {
        const asked = [];
        t.mock.method(globalThis, "fetch", async (url) => {
          asked.push(String(url));
          return Response.json([{ id: "weekly" }]);
        });
        let answerPages;
        const listed = new Promise((resolve) => (answerPages = resolve));
        // The starter callback stays set throughout: the library's own gate
        // holds even if the shell offers it too early.
        const props = base({ tool: () => listed, onStarter: async () => {} });
        const show = (more) => createElement(Library, { ...props, ...more });
        const app = await mount(show({ projects: [], projectsStatus: "loading" }));
        let flashed = !!app.host.querySelector(".get-started");
        const observer = new window.MutationObserver((records) => {
          for (const { addedNodes } of records)
            for (const node of addedNodes)
              if (node.matches?.(".get-started") || node.querySelector?.(".get-started"))
                flashed = true;
        });
        observer.observe(app.host, { childList: true, subtree: true });
        const steps = {
          list_pages: () =>
            act(() => answerPages({ pages, next_cursor: null, principal: "user:alice" })),
          list_projects: () => app.rerender(show({ projects, projectsStatus: "ready" })),
        };
        const second = first === "list_pages" ? "list_projects" : "list_pages";
        for (const step of [first, second]) {
          await steps[step]();
          await settle();
        }
        await settle();
        observer.disconnect();
        assert.equal(flashed, false);
        assert.equal(asked.includes("/api/starters"), false, "nor asks for its examples");
        await app.unmount();
      });

// React holds a Suspense boundary's content for 300 ms after its fallback, so
// the screen's chunk loads during the wait for Projects, behind the skeleton.
for (const [screen, base] of [
  ["Home", homeProps],
  ["All Pages", libraryProps],
])
  test(`${screen} shows Get started in the commit that confirms an empty account`, async (t) => {
    const asked = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      asked.push(String(url));
      return Response.json([{ id: "weekly" }]);
    });
    const props = base({ tool: async () => NONE, onStarter: async () => {} });
    const show = (more) => createElement(Library, { ...props, ...more });
    const app = await mount(show({ projects: [], projectsStatus: "loading" }));
    await settle();
    assert.equal(app.host.querySelector(".get-started"), null);
    assert.ok(app.host.querySelector(".library-state .nb-skeleton"), "the skeleton holds");
    assert.deepEqual(asked, [], "the examples wait for the confirmed answer");
    // Checked before awaiting: `act` has flushed one render, and no timer ran.
    const rendered = app.rerender(show({ projects: [], projectsStatus: "ready" }));
    assert.ok(app.host.querySelector(".get-started"), "no commit between the two");
    assert.equal(app.host.querySelector(".library-state .nb-skeleton"), null);
    assert.ok(asked.includes("/api/starters"));
    await rendered;
    await settle();
    await app.unmount();
  });

// No browser sign-in lacks write; this keeps the text right for a credential
// that does, if one reaches the library.
test("a read-only account with nothing listed isn't asked to write", async () => {
  for (const view of [{}, { access: "owned" }]) {
    const app = await mount(
      createElement(Library, libraryProps({ tool: async () => NONE, view, canWrite: false })),
    );
    assert.equal(
      app.host.querySelector(".library-empty").textContent,
      "No Pages yet. Pages shared with you appear under Shared with you.",
    );
    await app.unmount();
  }
});

test("Get started counts the Pages in Trash from this account's own answer", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([{ id: "weekly" }]));
  for (const [principal, line] of [
    ["user:alice", "4 in Trash"],
    ["user:mallory", undefined],
  ]) {
    let trash = 0;
    const app = await mount(
      createElement(
        Library,
        homeProps({
          projects: [],
          tool: async () => ({ ...NONE, principal, quota: { limit: 9, count: 0, trash_count: 4 } }),
          onStarter: async () => {},
          onTrash: () => trash++,
        }),
      ),
    );
    await settle();
    const link = app.host.querySelector(".get-started-trash a");
    assert.equal(link?.textContent, line);
    if (link) {
      await click(link);
      assert.equal(trash, 1);
    }
    await app.unmount();
  }
});

test("ProjectsIndex omits the count note while paginated, loading more, or stalled", async () => {
  const firstId = `prj_${crypto.randomUUID()}`;
  const secondId = `prj_${crypto.randomUUID()}`;
  const more = deferred();
  let failSecond = true;
  const tool = async (name, args) => {
    if (name === "list_projects") {
      if (!args?.cursor)
        return {
          projects: [{ project_id: firstId, title: "Alpha", updated_at: "2026-03-02T00:00:00Z" }],
          next_cursor: "page-2",
        };
      if (failSecond) {
        failSecond = false;
        return more.promise;
      }
      return {
        projects: [{ project_id: secondId, title: "Beta", updated_at: "2026-03-01T00:00:00Z" }],
        next_cursor: null,
      };
    }
    if (name === "list_pages") return { pages: [], next_cursor: null };
    if (name === "page_cards") return { cards: {} };
    return {};
  };
  const { host, unmount } = await mount(
    createElement(ProjectsIndex, {
      tool,
      onNavigate: () => {},
      onOpenProject: () => {},
      onError: () => {},
      onRetry: (retry) => retry(),
    }),
  );
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(host.querySelector("h1 .library-list-note"), null, "no count while cursor remains");

  // Loading more (state = more): still no partial count.
  await click(button(host, "Load more Projects"));
  assert.equal(host.querySelector("h1 .library-list-note"), null, "no count during loadingMore");

  // Stalled pagination (state = stalled): still no partial count.
  more.reject(new Error("offline"));
  await settle();
  assert.equal(host.querySelector("h1 .library-list-note"), null, "no count while stalled");

  // Retry finishes with cursor = null: exact count appears.
  await click(button(host, "Try again"));
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(host.querySelector("h1 .library-list-note")?.textContent, "2 Projects");
  await unmount();
});

test("Trash, mobile save status, and phone Project cover stylesheets keep their layout contracts", async () => {
  const { readFileSync } = await import("node:fs");
  const styleCss = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const homeCss = readFileSync(new URL("./library-home.css", import.meta.url), "utf8");
  const listCss = readFileSync(new URL("./library-list.css", import.meta.url), "utf8");
  assert.doesNotMatch(
    styleCss,
    /\.page-card-meta\s*\{/,
    "legacy 58px mobile trash date cap removed",
  );
  assert.doesNotMatch(
    styleCss,
    /\.document-status\s*\{\s*max-width:\s*50px;/,
    "50px mobile status wrap trap removed",
  );
  assert.match(
    homeCss,
    /@media\s*\(max-width:\s*640px\)\s*\{[^}]*\.home-projects\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/s,
  );
  assert.match(listCss, /\.trash-row-meta\s*\{[^}]*white-space:\s*nowrap;/s);
});
