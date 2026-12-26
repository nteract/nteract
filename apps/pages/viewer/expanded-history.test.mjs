import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import {
  FOCUS_LINK_EVENT,
  focusUrl,
  readFocusParam,
  shownFocus,
  writePageRoute,
} from "../shared/routes.ts";
import {
  EXPANDED_STATE_KEY,
  matchesCurrentFocus,
  openExpandedHistory,
} from "./expanded-history.ts";
import { liveTableLink } from "./live-table-view.ts";
import { validTableId } from "../shared/live-tables.ts";
import { openDiagramViewer, openImageViewer } from "./diagram-viewer.ts";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "prj_22222222-2222-4222-8222-222222222222";
const ASSET_ID = "a".repeat(64);

function createFakeWindow(initialUrl) {
  const stack = [{ url: initialUrl, state: { pageId: PAGE_ID } }];
  let index = 0;
  let backCalls = 0;
  let pushCalls = 0;
  let replaceCalls = 0;
  const listeners = new Set();
  const linkListeners = new Set();
  const listenersOf = (type) =>
    type === "popstate" ? listeners : type === FOCUS_LINK_EVENT ? linkListeners : new Set();

  const resolve = (url) => new URL(url ?? stack[index].url, stack[index].url).href;
  const emitPop = () => {
    for (const listener of Array.from(listeners)) listener();
  };

  const win = {
    get location() {
      return { href: stack[index].url };
    },
    history: {
      get state() {
        return stack[index].state;
      },
      pushState(data, _unused, url) {
        pushCalls++;
        stack.splice(index + 1);
        stack.push({ url: resolve(url), state: data });
        index = stack.length - 1;
      },
      replaceState(data, _unused, url) {
        replaceCalls++;
        stack[index] = { url: resolve(url), state: data };
      },
      back() {
        backCalls++;
        if (index > 0) {
          index--;
          emitPop();
        }
      },
    },
    addEventListener(type, listener) {
      listenersOf(type).add(listener);
    },
    removeEventListener(type, listener) {
      listenersOf(type).delete(listener);
    },
    /** A link in the open document: its own entry, then the shell's event. */
    followLink(url) {
      win.history.pushState({ pageId: PAGE_ID }, "", url);
      for (const listener of Array.from(linkListeners)) listener();
    },
    simulateBack() {
      if (index > 0) {
        index--;
        emitPop();
      }
    },
    counts: () => ({ backCalls, pushCalls, replaceCalls, depth: stack.length, index }),
  };
  return win;
}

test("readFocusParam, shownFocus, focusUrl, and writePageRoute handle view and image links on Pages and Projects", () => {
  const pageBase = `https://pages.invalid/p/${PAGE_ID}/My-Page`;
  const projectBase = `https://pages.invalid/project/${PROJECT_ID}`;

  assert.deepEqual(readFocusParam(`${pageBase}?view=revenue`), { kind: "view", id: "revenue" });
  assert.deepEqual(readFocusParam(`${pageBase}?image=${ASSET_ID}`), {
    kind: "image",
    id: ASSET_ID,
  });
  assert.deepEqual(readFocusParam(`${projectBase}?view=forecast`), {
    kind: "view",
    id: "forecast",
  });
  assert.equal(readFocusParam(`${pageBase}?image=not-a-sha`), null);
  assert.equal(readFocusParam("https://pages.invalid/pages?view=revenue"), null);

  assert.deepEqual(shownFocus(PAGE_ID, `${pageBase}?view=revenue`), {
    kind: "view",
    id: "revenue",
  });
  assert.equal(
    shownFocus("33333333-3333-4333-8333-333333333333", `${pageBase}?view=revenue`),
    null,
  );

  assert.equal(
    focusUrl(`${pageBase}?thread=t1#intro`, { kind: "view", id: "revenue" }),
    `/p/${PAGE_ID}/My-Page?thread=t1&view=revenue#intro`,
  );
  assert.equal(
    focusUrl(`${pageBase}?thread=t1&view=revenue#intro`, null),
    `/p/${PAGE_ID}/My-Page?thread=t1#intro`,
  );

  // writePageRoute preserves ?view= on replace (e.g. slug update) and clears it on push.
  const win = createFakeWindow(`${pageBase}?view=revenue#sec`);
  writePageRoute(PAGE_ID, {
    replace: true,
    slug: "Renamed-Page",
    history: win.history,
    location: new URL(win.location.href),
  });
  assert.equal(
    win.location.href,
    `https://pages.invalid/p/${PAGE_ID}/Renamed-Page?view=revenue#sec`,
  );

  writePageRoute(PAGE_ID, {
    replace: false,
    slug: "Fresh-Visit",
    history: win.history,
    location: new URL(win.location.href),
  });
  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Fresh-Visit`);
});

test("openExpandedHistory: click maximize pushes ?view=, Back closes overlay without extra back()", () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
  let closed = 0;

  const handle = openExpandedHistory({
    focus: { kind: "view", id: "revenue" },
    fromUrl: false,
    onClose: () => {
      closed++;
      handle.close();
    },
    win,
  });

  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo?view=revenue`);
  assert.equal(win.history.state[EXPANDED_STATE_KEY], true);
  assert.equal(matchesCurrentFocus({ kind: "view", id: "revenue" }, win), true);

  win.simulateBack();
  assert.equal(closed, 1);
  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo`);
  assert.equal(win.counts().backCalls, 0);
});

test("openExpandedHistory: Close button after click maximize pops synthetic entry via history.back()", async () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
  const handle = openExpandedHistory({
    focus: { kind: "image", id: ASSET_ID },
    fromUrl: false,
    onClose: () => {},
    win,
  });

  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo?image=${ASSET_ID}`);
  handle.close();
  await Promise.resolve();
  assert.equal(win.counts().backCalls, 1);
  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo`);
});

test("openExpandedHistory: inline diagram (focus: null) still supports Back-button close", () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
  let closed = 0;
  const handle = openExpandedHistory({
    focus: null,
    fromUrl: false,
    onClose: () => {
      closed++;
      handle.close();
    },
    win,
  });

  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo`);
  assert.equal(win.history.state[EXPANDED_STATE_KEY], true);

  win.simulateBack();
  assert.equal(closed, 1);
  assert.equal(win.history.state[EXPANDED_STATE_KEY], undefined);
});

test("openExpandedHistory: deeplink (fromUrl: true) does not push and clears query via replaceState on close", () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo?view=revenue`);
  const handle = openExpandedHistory({
    focus: { kind: "view", id: "revenue" },
    fromUrl: true,
    onClose: () => {},
    win,
  });

  assert.equal(win.counts().pushCalls, 0);
  handle.close();
  assert.equal(win.counts().backCalls, 0);
  assert.equal(win.counts().replaceCalls, 1);
  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo`);
});

test("openExpandedHistory: unmounting detaches listeners without mutating history", () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
  let closed = 0;
  const handle = openExpandedHistory({
    focus: { kind: "view", id: "revenue" },
    fromUrl: false,
    onClose: () => closed++,
    win,
  });

  handle.close({ unmounting: true });
  assert.equal(win.counts().backCalls, 0);
  win.simulateBack();
  assert.equal(closed, 0);
});

test("openImageViewer and openDiagramViewer integrate with browser URL and popstate", () => {
  const dom = new JSDOM(`<!doctype html><body><button id="opener">Expand</button></body>`, {
    url: `https://pages.invalid/p/${PAGE_ID}/Demo`,
  });
  const doc = dom.window.document;
  const img = doc.createElement("img");
  img.src = `https://pages.invalid/api/pages/${PAGE_ID}/assets/${ASSET_ID}`;
  Object.defineProperty(img, "naturalWidth", { value: 400 });
  Object.defineProperty(img, "naturalHeight", { value: 300 });
  doc.body.appendChild(img);

  const viewer = openImageViewer({
    image: img,
    label: "Chart",
    opener: doc.getElementById("opener"),
    focus: { kind: "image", id: ASSET_ID },
  });
  assert.equal(
    dom.window.location.href,
    `https://pages.invalid/p/${PAGE_ID}/Demo?image=${ASSET_ID}`,
  );
  assert.equal(viewer.state.name, "idle");

  // Simulate Back restoring the pre-expand entry.
  dom.window.history.replaceState({ pageId: PAGE_ID }, "", `/p/${PAGE_ID}/Demo`);
  dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
  assert.equal(viewer.state.name, "closed");

  // Mermaid diagram opens with state-only entry and closes cleanly on close({ unmounting: true }).
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "200");
  svg.setAttribute("height", "100");
  doc.body.appendChild(svg);
  const diagram = openDiagramViewer({ svg, label: "Flow" });
  assert.equal(dom.window.history.state[EXPANDED_STATE_KEY], true);
  diagram.close({ unmounting: true });
  assert.equal(diagram.state.name, "closed");
});

test("a link to the item an overlay shows keeps it open, and it closes from the link's entry", async () => {
  const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
  let closed = 0;
  const handle = openExpandedHistory({
    focus: { kind: "view", id: "revenue" },
    onClose: () => closed++,
    win,
  });
  win.followLink("?thread=t1&view=revenue");
  assert.equal(closed, 0);
  // Back to the entry the overlay pushed still names it.
  win.simulateBack();
  assert.equal(closed, 0);
  win.followLink("?thread=t1&view=revenue");
  handle.close();
  await Promise.resolve();
  assert.equal(win.counts().backCalls, 0, "the link's entry isn't the overlay's to leave");
  assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo?thread=t1`);
});

test("a link to another item closes the overlay without moving history", async () => {
  for (const focus of [{ kind: "view", id: "revenue" }, null]) {
    const win = createFakeWindow(`https://pages.invalid/p/${PAGE_ID}/Demo`);
    let closed = 0;
    const handle = openExpandedHistory({
      focus,
      onClose: () => {
        closed++;
        handle.close();
      },
      win,
    });
    const { replaceCalls } = win.counts();
    win.followLink("?view=forecast");
    await Promise.resolve();
    assert.equal(closed, 1);
    assert.equal(win.location.href, `https://pages.invalid/p/${PAGE_ID}/Demo?view=forecast`);
    assert.equal(win.counts().backCalls, 0);
    assert.equal(win.counts().replaceCalls, replaceCalls);
    win.simulateBack();
    assert.equal(closed, 1, "it stopped listening");
  }
});

test("a table's address keeps its document and drops the rest", () => {
  const page = "https://pages.example/p/11111111-1111-4111-8111-111111111111/Plan";
  assert.equal(
    liveTableLink(`${page}?thread=t1&view=sales#goals`, "papers"),
    `${page}?table=papers`,
  );
  assert.equal(
    liveTableLink("https://pages.example/project/prj_a1b2c3?table=old", "papers"),
    "https://pages.example/project/prj_a1b2c3?table=papers",
  );
  assert.deepEqual(readFocusParam(`${page}?table=papers`), { kind: "table", id: "papers" });
  for (const id of ["papers", "a-b_c9", `a${"b".repeat(63)}`, `a${"b".repeat(64)}`, "9a", "A", ""])
    assert.equal(!!readFocusParam(`${page}?table=${id}`), validTableId(id), id);
});
