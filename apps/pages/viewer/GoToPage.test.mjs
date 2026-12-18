import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as A from "@automerge/automerge";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { orderedBlockIds } from "../model/order.ts";
import { pageOutline } from "../model/page-outline.ts";
import { richFromSource } from "../model/richtext-test-support.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  location: dom.window.location,
  // heading-links.ts escapes block ids for its selectors.
  CSS: { escape: (value) => String(value).replace(/["\\]/g, "\\$&") },
  IS_REACT_ACT_ENVIRONMENT: true,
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
  stdin: {
    contents:
      'export * from "./GoToPage.tsx"; export { outlineCaretItem, outlinePresence, outlineScrollItem, outlineTargets, pageOutlineShown } from "./PageOutline.tsx";',
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    loader: "ts",
  },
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
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
      },
    },
  ],
});
const {
  GoToPage,
  outlineCaretItem,
  outlinePresence,
  outlineScrollItem,
  outlineTargets,
  pageOutlineShown,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

function makeDoc(blocks) {
  return A.change(A.init(), (draft) => {
    draft.blocks = {};
    blocks.forEach((block, index) => {
      draft.blocks[block.id] = { position: `a${index}`, markdown: block.markdown };
    });
    for (const block of blocks) richFromSource(draft, block.id);
  });
}
const DOC = makeDoc([
  {
    id: "b1",
    markdown:
      "## Decision to make\n\nHow should teams join?\n\n### Team invites\n\nA small cohort.",
  },
  {
    id: "b2",
    markdown: "### Open enrollment\n\nA sign-up link.\n\n## Decision\n\nRecord the rollout.",
  },
]);
const ITEMS = pageOutline(DOC);
const id = (text) => ITEMS.find((item) => item.text === text).id;

/** The article as the editor draws it: each block's headings and a paragraph
 * after each. `tops` says how far down the window each heading is. */
function article(t, tops = {}) {
  const main = document.body.appendChild(document.createElement("main"));
  main.className = "document";
  const root = main.appendChild(document.createElement("article"));
  for (const blockId of orderedBlockIds(DOC)) {
    const section = root.appendChild(document.createElement("section"));
    section.dataset.blockId = blockId;
    const content = section.appendChild(document.createElement("wg-content"));
    for (const item of ITEMS.filter((entry) => entry.blockId === blockId)) {
      const heading = content.appendChild(document.createElement(`h${item.level}`));
      heading.textContent = item.text;
      heading.getBoundingClientRect = () => ({ top: tops[item.text] ?? 1000 });
      content.appendChild(document.createElement("p")).textContent = `Under ${item.text}`;
    }
  }
  t.after(() => main.remove());
  return root;
}

function session() {
  return {
    pageId: "page-a",
    identity: { principal: "account-a" },
    doc: DOC,
    now: () => 1000,
    watchPresence: () => () => {},
    observeChange: () => () => {},
    agentProgress: new Map(),
    agentPresence: new Map(),
    peers: new Map(),
  };
}

async function goTo(t, props = {}) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const calls = [];
  await act(() =>
    root.render(
      createElement(GoToPage, {
        session: session(),
        openComments: 0,
        onClose: () => calls.push("close"),
        onNavigate: () => calls.push("navigate"),
        ...props,
      }),
    ),
  );
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  return { container, calls };
}

/** Draws the Page's own outline panel, on screen or not. */
function pageOutlinePanel(t, shown) {
  const panel = document.body.appendChild(document.createElement("nav"));
  panel.className = "page-outline-panel";
  panel.getClientRects = () => (shown ? [{}] : []);
  t.after(() => panel.remove());
}

test("the reader's section is the last heading at or above the fold line", (t) => {
  const root = article(t, {
    "Decision to make": -400,
    "Team invites": 120,
    "Open enrollment": 137,
  });
  const targets = outlineTargets(root, ITEMS);
  assert.deepEqual(
    targets.map((target) => target.el.textContent),
    ["Decision to make", "Team invites", "Open enrollment", "Decision"],
  );
  assert.equal(outlineScrollItem(targets), id("Team invites"));
  // Above every heading: the first one.
  assert.equal(outlineScrollItem(outlineTargets(article(t), ITEMS)), id("Decision to make"));
  assert.equal(outlineScrollItem([]), null);
  assert.deepEqual(outlineTargets(null, ITEMS), []);
});

test("the caret's section is the heading it is in or under, and none outside the article", (t) => {
  const root = article(t);
  const targets = outlineTargets(root, ITEMS);
  const put = (node) => window.getSelection().collapse(node, 0);
  const paragraphs = [...root.querySelectorAll("p")];
  put(paragraphs[1].firstChild);
  assert.equal(outlineCaretItem(root, targets), id("Team invites"));
  put(root.querySelectorAll("h2")[1].firstChild);
  assert.equal(outlineCaretItem(root, targets), id("Decision"));
  // A caret elsewhere, such as in Go to's field, is not in a section.
  const outside = document.body.appendChild(document.createElement("p"));
  outside.textContent = "Outside";
  t.after(() => outside.remove());
  put(outside.firstChild);
  assert.equal(outlineCaretItem(root, targets), null);
  window.getSelection().removeAllRanges();
  assert.equal(outlineCaretItem(root, targets), null);
});

test("participants are listed under the heading their block and caret are in", () => {
  const order = orderedBlockIds(DOC);
  const ada = { key: "ada", name: "Ada", blockId: "b2", caretOffset: 0 };
  const far = { key: "far", name: "Far", blockId: "b2", caretOffset: 10_000 };
  const lost = { key: "lost", name: "Lost", blockId: "gone", caretOffset: 0 };
  const map = outlinePresence(ITEMS, order, [ada, far, lost]);
  assert.deepEqual([...map.get(id("Open enrollment"))], [ada]);
  assert.deepEqual([...map.get(id("Decision"))], [far]);
  assert.equal([...map.values()].flat().includes(lost), false);
});

test("the Page's outline counts as shown only while it is drawn", (t) => {
  assert.equal(pageOutlineShown(), false, "not mounted");
  pageOutlinePanel(t, false);
  assert.equal(pageOutlineShown(), false, "mounted, and hidden at this size");
  document.querySelector(".page-outline-panel").getClientRects = () => [{}];
  assert.equal(pageOutlineShown(), true);
});

test("without the Page's outline on screen, Go to shows it: levels and the reader's section", async (t) => {
  article(t, { "Decision to make": -400, "Team invites": -20 });
  pageOutlinePanel(t, false);
  const { container, calls } = await goTo(t);
  const group = container.querySelector('[role="group"]');
  assert.equal(
    document.getElementById(group.getAttribute("aria-labelledby")).textContent,
    "Outline",
  );
  const rows = [...group.querySelectorAll('[role="option"]')];
  assert.deepEqual(
    rows.map((row) => [row.textContent, row.dataset.level, row.getAttribute("aria-current")]),
    [
      ["Decision to make", "2", null],
      ["Team invites", "3", "location"],
      ["Open enrollment", "3", null],
      ["Decision", "2", null],
    ],
  );
  // Rows are the only controls: no follow buttons inside the list.
  assert.equal(group.querySelector("button"), null);
  await act(() => rows[3].click());
  assert.deepEqual(calls, ["navigate", "close"]);
});

test("the caret's section wins over the scroll position", async (t) => {
  const root = article(t, { "Decision to make": -400, "Team invites": -20 });
  window.getSelection().collapse([...root.querySelectorAll("p")][3].firstChild, 0);
  t.after(() => window.getSelection().removeAllRanges());
  const { container } = await goTo(t);
  assert.equal(container.querySelector('[aria-current="location"]').textContent, "Decision");
});

test("beside the Page's own outline, Go to does not repeat it; matches still show", async (t) => {
  article(t);
  pageOutlinePanel(t, true);
  const resting = await goTo(t, { project: { title: "Search beta", open() {} } });
  assert.deepEqual(
    [...resting.container.querySelectorAll('[role="option"]')].map((row) => row.textContent),
    ["Search beta"],
  );
  assert.equal(resting.container.querySelector('[role="group"]'), null);
  const typing = await goTo(t, { query: "rollout" });
  const found = typing.container.querySelector('[role="group"][aria-label="On this Page"]');
  assert.equal(found.querySelectorAll('[role="option"]').length, 1);
});
