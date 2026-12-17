import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { MOBILE_COMMENT_HINT, mobileCommentScope } from "./mobile-comment.ts";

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
  entryPoints: [fileURLToPath(new URL("./MobileBar.tsx", import.meta.url))],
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
const { MobileBar } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const STYLES = [
  ["p", "Paragraph"],
  ["h1", "Heading 1"],
];

async function renderBar(
  t,
  { format = {}, onComment = () => true, onRun = () => {}, onFocusChange = () => {} } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = {
    format: { focused: true, ...format },
    editable: true,
    styles: STYLES,
    onRun,
    onStyle: () => {},
    onImage: () => {},
    onComment,
    onFocusChange,
    barRef: { current: null },
    editorDom: null,
  };
  await act(async () => root.render(createElement(MobileBar, props)));
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const bar = document.querySelector("[role='toolbar'][aria-label='Text formatting']");
  return {
    bar,
    rerender: (format) =>
      act(async () =>
        root.render(createElement(MobileBar, { ...props, format: { focused: true, ...format } })),
      ),
    button: (name) => [...bar.querySelectorAll("button")].find((b) => b.ariaLabel === name),
    status: () => bar.querySelector("[role='status']"),
  };
}

const click = (element) =>
  act(async () =>
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })),
  );

test("the comment scope is the selection, else a paragraph with text, else nothing", () => {
  assert.equal(mobileCommentScope({ selected: true, paragraphText: "" }), "selection");
  assert.equal(mobileCommentScope({ selected: false, paragraphText: "Ship it" }), "paragraph");
  for (const paragraphText of [undefined, "", "   ", "\ufffc", " \ufffc "])
    assert.equal(mobileCommentScope({ selected: false, paragraphText }), "none");
});

test("the bar's Comment button is an action named for its target, never a comments toggle", async (t) => {
  const view = await renderBar(t, { format: { commentScope: "selection" } });
  const names = [...view.bar.querySelectorAll("button")].map((button) => button.ariaLabel);
  assert.deepEqual(names, [
    "Bold",
    "Italic",
    "Bulleted list",
    "Insert image or dataset",
    "Comment on selection",
    "More formatting",
  ]);
  assert.equal(
    names.some((name) => /^Comments\b/.test(name)),
    false,
    "showing the comments list is the header's job",
  );
  const comment = view.button("Comment on selection");
  assert.equal(comment.hasAttribute("aria-pressed"), false);
  assert.equal(comment.hasAttribute("aria-expanded"), false);
  assert.equal(comment.disabled, false);
  assert.equal(view.bar.querySelector(".mobile-bar-count"), null, "no open-comment badge");
  await view.rerender({ commentScope: "paragraph" });
  assert.ok(view.button("Comment on paragraph"));
  await view.rerender({ commentScope: "none" });
  assert.equal(view.button("Comment").disabled, false, "an empty paragraph still explains itself");
});

test("Comment runs the comment action, and asks for a selection when there's nothing to comment on", async (t) => {
  const results = [true, false];
  let calls = 0;
  const view = await renderBar(t, {
    format: { commentScope: "paragraph" },
    onComment: () => results[calls++],
  });
  assert.equal(view.status().textContent, "", "the live region starts empty");
  await click(view.button("Comment on paragraph"));
  assert.equal(calls, 1);
  assert.equal(view.status().textContent, "");
  await view.rerender({ commentScope: "none" });
  await click(view.button("Comment"));
  assert.equal(calls, 2);
  assert.equal(view.status().textContent, MOBILE_COMMENT_HINT);
});

test("the More menu no longer repeats Comment on selection", async (t) => {
  const ran = [];
  const view = await renderBar(t, { onRun: (name) => ran.push(name) });
  await click(view.button("More formatting"));
  const items = [...document.querySelectorAll("[role='menuitem']")].map((item) => item.textContent);
  assert.ok(items.includes("Text color and highlight"));
  assert.equal(items.includes("Comment on selection"), false);
  assert.deepEqual(ran, []);
});

test("Escape from the color menu keeps the bar while More has keyboard focus", async (t) => {
  let focused;
  const view = await renderBar(t, {
    onFocusChange: (value) => {
      focused = value;
    },
  });
  const more = view.button("More formatting");
  await click(more);
  const colors = view.bar.querySelector('[role="menuitem"]');
  await act(async () => colors.focus());
  await click(colors);
  assert.equal(document.activeElement.ariaLabel, "Default text color");
  const escape = () =>
    act(async () => {
      document.activeElement.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
  await escape();
  assert.equal(document.activeElement.textContent, "Text color and highlight");
  await escape();
  assert.equal(document.activeElement, more);
  assert.equal(focused, true);
  await act(async () => more.blur());
  assert.equal(focused, false);
});

test("inside a table, More offers row and column actions instead of Insert table", async (t) => {
  const ran = [];
  const view = await renderBar(t, { onRun: (name) => ran.push(name) });
  const items = () =>
    [...view.bar.querySelectorAll("[role='menuitem']")].map((item) => item.textContent);
  await click(view.button("More formatting"));
  assert.ok(items().includes("Insert table"));
  assert.equal(items().includes("Insert row below"), false);
  await view.rerender({ table: true });
  assert.equal(items().includes("Insert table"), false);
  for (const label of [
    "Insert row below",
    "Insert row above",
    "Insert column right",
    "Insert column left",
    "Delete row",
    "Delete column",
  ])
    assert.ok(items().includes(label), label);
  const row = [...view.bar.querySelectorAll("[role='menuitem']")].find(
    (item) => item.textContent === "Insert row below",
  );
  assert.equal(row.disabled, false);
  await click(row);
  assert.deepEqual(ran, ["row-after"]);
});

test("with an image or a dataframe selected, text style, marks and lists are disabled", async (t) => {
  for (const atom of ["image", "dataframe"]) {
    const view = await renderBar(t, { format: { atom } });
    for (const label of ["Text style", "Bold", "Italic", "Bulleted list"])
      assert.equal(
        view.bar.querySelector(`[aria-label="${label}"]`).disabled,
        true,
        `${atom} ${label}`,
      );
  }
});

for (const atom of ["image", "dataframe"])
  test(`with ${atom === "image" ? "an image" : "a dataframe"} selected, More offers only undo and redo`, async (t) => {
    const ran = [];
    const view = await renderBar(t, {
      format: { atom, undo: true, redo: true, link: true },
      onRun: (name) => ran.push(name),
    });
    await click(view.button("More formatting"));
    const items = [...view.bar.querySelectorAll("[role='menuitem']")];
    const enabled = items.filter((item) => !item.disabled).map((item) => item.textContent);
    // Insert table would replace the selected node; the lists would wrap it.
    assert.deepEqual(enabled, ["Undo", "Redo"], atom);
    for (const item of items.filter((entry) => entry.disabled)) await click(item);
    assert.deepEqual(ran, [], `${atom}: a disabled entry ran`);
  });

test("with any other node selected, More offers only undo and redo", async (t) => {
  // A preserved block or a rule: selectable as a node, with no atom label.
  const view = await renderBar(t, {
    format: { atom: null, nodeSelected: true, undo: true, redo: true, link: true },
  });
  await click(view.button("More formatting"));
  const enabled = [...view.bar.querySelectorAll("[role='menuitem']")]
    .filter((item) => !item.disabled)
    .map((item) => item.textContent);
  assert.deepEqual(enabled, ["Undo", "Redo"]);
});

test("with any node selected, text style, marks and lists are disabled", async (t) => {
  const view = await renderBar(t, { format: { atom: null, nodeSelected: true } });
  for (const label of ["Text style", "Bold", "Italic", "Bulleted list"])
    assert.equal(view.bar.querySelector(`[aria-label="${label}"]`).disabled, true, label);
});

test("in a code block the marks are disabled; text style, lists and the rest stay", async (t) => {
  const view = await renderBar(t, {
    format: { codeBlock: true, style: "code", undo: true, redo: true, link: true },
  });
  for (const [label, disabled] of [
    ["Text style", false],
    ["Bold", true],
    ["Italic", true],
    ["Bulleted list", false],
  ])
    assert.equal(view.bar.querySelector(`[aria-label="${label}"]`).disabled, disabled, label);
  await click(view.button("More formatting"));
  const off = [...view.bar.querySelectorAll("[role='menuitem']")]
    .filter((item) => item.disabled)
    .map((item) => item.textContent);
  assert.deepEqual(off, ["Text color and highlight", "Strikethrough", "Inline code", "Link"]);
});
