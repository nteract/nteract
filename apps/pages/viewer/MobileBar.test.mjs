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
  {
    format = {},
    onComment = () => true,
    onRun = () => {},
    onFocusChange = () => {},
    onGoTo,
    onStyle = () => {},
  } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = {
    format: { focused: true, ...format },
    editable: true,
    styles: STYLES,
    onRun,
    onStyle,
    onGoTo,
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

const names = (view) => [...view.bar.querySelectorAll("button")].map((button) => button.ariaLabel);

test("while typing the bar is Go to, formats, Insert, Undo, Redo and Comment", async (t) => {
  const view = await renderBar(t, { format: { commentScope: "paragraph" } });
  assert.deepEqual(names(view), [
    "Go to",
    "More formatting",
    "Insert",
    "Undo",
    "Redo",
    "Comment on paragraph",
  ]);
  const comment = view.button("Comment on paragraph");
  assert.equal(comment.textContent, "Comment", "the button shows its name");
  assert.equal(comment.hasAttribute("aria-pressed"), false);
  assert.equal(comment.hasAttribute("aria-expanded"), false);
  await view.rerender({ commentScope: "none" });
  assert.equal(view.button("Comment").disabled, false, "an empty paragraph still explains itself");
});

test("with text selected the bar offers what acts on the selection, and Comment stays last", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { commentScope: "selection", bold: true, link: true },
    onRun: (name) => ran.push(name),
  });
  assert.deepEqual(names(view), [
    "Bold",
    "Italic",
    "Link",
    "Text color and highlight",
    "More formatting",
    "Comment on selection",
  ]);
  assert.equal(view.button("Bold").getAttribute("aria-pressed"), "true");
  assert.equal(view.button("Italic").getAttribute("aria-pressed"), "false");
  assert.equal(view.button("Link").hasAttribute("aria-pressed"), false, "Link is an action");
  await click(view.button("Bold"));
  await click(view.button("Link"));
  assert.deepEqual(ran, ["bold", "link"]);
});

test("a menu closes when its button leaves with the selection", async (t) => {
  const view = await renderBar(t, { format: { link: true } });
  await click(view.button("Insert"));
  assert.ok(view.bar.querySelector("[role='menu']"));
  await view.rerender({ commentScope: "selection" });
  assert.equal(view.bar.querySelector("[role='menu']"), null);
});

test("a maximized table has no Go to", async (t) => {
  const view = await renderBar(t, { format: { table: true, expandedTable: true } });
  assert.equal(view.button("Go to"), undefined);
  assert.ok(view.button("Insert"));
  // A selection in a cell still gets the buttons that act on it.
  await view.rerender({ table: true, expandedTable: true, commentScope: "selection" });
  assert.ok(view.button("Bold"));
  assert.ok(view.button("Text color and highlight"));
});

test("Go to closes an open menu and leaves the editor", async (t) => {
  let went = 0;
  const view = await renderBar(t, { onGoTo: () => went++ });
  await click(view.button("Insert"));
  assert.ok(view.bar.querySelector("[role='menu']"));
  await click(view.button("Go to"));
  assert.equal(view.bar.querySelector("[role='menu']"), null);
  assert.equal(went, 1);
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

/** The open menu's items by name. */
const entries = (view) =>
  [...view.bar.querySelectorAll("[role='menu'] button")].map((item) => [
    item.ariaLabel ?? item.textContent,
    item,
  ]);
const on = (view) =>
  entries(view)
    .filter(([, item]) => !item.disabled)
    .map(([name]) => name);

test("the format menu holds every style and mark in two rows, and shows which apply", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { style: "h1", strike: true, undo: true, redo: true },
    onRun: (name) => ran.push(name),
    onStyle: (style) => ran.push(style),
  });
  await click(view.button("More formatting"));
  assert.deepEqual(on(view), [
    "Text, Paragraph",
    "H1, Heading 1",
    "Bold",
    "Italic",
    "Strikethrough",
    "Inline code",
    "Text color and highlight",
  ]);
  assert.equal(view.bar.querySelectorAll("[role='menu'] [role='group']").length, 2);
  const checked = entries(view)
    .filter(([, item]) => item.getAttribute("aria-checked") === "true")
    .map(([name]) => name);
  assert.deepEqual(checked, ["H1, Heading 1", "Strikethrough"]);
  await click(entries(view).find(([name]) => name === "Text, Paragraph")[1]);
  assert.deepEqual(ran, ["p"]);
  assert.equal(view.bar.querySelector("[role='menu']"), null, "a pick closes the menu");
});

const escape = () =>
  act(async () => {
    document.activeElement.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });

test("Escape steps from colors to the format menu to its button", async (t) => {
  let focused;
  const view = await renderBar(t, {
    onFocusChange: (value) => {
      focused = value;
    },
  });
  const more = view.button("More formatting");
  await click(more);
  const colors = entries(view).find(([name]) => name === "Text color and highlight")[1];
  await act(async () => colors.focus());
  await click(colors);
  assert.equal(document.activeElement.ariaLabel, "Default text color");
  await escape();
  assert.equal(document.activeElement.ariaLabel, "Text color and highlight");
  await escape();
  assert.equal(document.activeElement, more);
  assert.equal(focused, true);
  await act(async () => more.blur());
  assert.equal(focused, false);
});

test("Escape from the selection's colors returns to its button", async (t) => {
  const view = await renderBar(t, { format: { commentScope: "selection" } });
  const button = view.button("Text color and highlight");
  await click(button);
  await act(async () => view.bar.querySelector("[role='menu'] button").focus());
  await escape();
  assert.equal(document.activeElement, button);
  assert.equal(view.bar.querySelector("[role='menu']"), null);
});

test("inside a table, Insert offers row and column actions instead of Insert table", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { link: true },
    onRun: (name) => ran.push(name),
  });
  await click(view.button("Insert"));
  assert.deepEqual(on(view), [
    "Insert image or dataset",
    "Insert table",
    "Insert live table",
    "Link",
    "Bulleted list",
    "Numbered list",
    "Task list",
  ]);
  await view.rerender({ table: true, link: true });
  assert.deepEqual(on(view), [
    "Insert image or dataset",
    "Insert row below",
    "Insert row above",
    "Insert column right",
    "Insert column left",
    "Delete row",
    "Delete column",
    "Link",
    "Bulleted list",
    "Numbered list",
    "Task list",
  ]);
  await click(entries(view).find(([name]) => name === "Insert row below")[1]);
  assert.deepEqual(ran, ["row-after"]);
});

for (const [kind, node] of [
  ["an image", { atom: "image" }],
  ["a dataframe", { atom: "dataframe" }],
  // A preserved block or a rule: selectable as a node, with no atom label.
  ["any other node", { atom: null, nodeSelected: true }],
])
  test(`with ${kind} selected, only undo, redo and the image picker stay on`, async (t) => {
    const ran = [];
    const view = await renderBar(t, {
      format: { ...node, commentScope: "selection", undo: true, redo: true, link: true },
      onRun: (name) => ran.push(name),
    });
    assert.ok(view.button("Go to"), "the text buttons don't show for a node");
    assert.equal(view.button("Undo").disabled, false);
    assert.equal(view.button("Redo").disabled, false);
    await click(view.button("More formatting"));
    assert.deepEqual(on(view), []);
    for (const [, item] of entries(view).filter(([, entry]) => entry.disabled)) await click(item);
    // Insert table would replace the selected node.
    await click(view.button("Insert"));
    assert.deepEqual(on(view), ["Insert image or dataset"]);
    assert.deepEqual(ran, [], "a disabled entry ran");
  });

test("in a code block the marks are disabled; text style, lists and the rest stay", async (t) => {
  const view = await renderBar(t, {
    format: { codeBlock: true, style: "code", undo: true, redo: true, link: true },
  });
  await click(view.button("More formatting"));
  assert.deepEqual(on(view), ["Text, Paragraph", "H1, Heading 1"]);
  await click(view.button("Insert"));
  assert.deepEqual(on(view), [
    "Insert image or dataset",
    "Insert table",
    "Insert live table",
    "Bulleted list",
    "Numbered list",
    "Task list",
  ]);
});

test("Redo stays on the bar, off until there is something to redo", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { undo: true },
    onRun: (name) => ran.push(name),
  });
  assert.equal(view.button("Redo").disabled, true);
  await view.rerender({ undo: true, redo: true });
  await click(view.button("Redo"));
  assert.deepEqual(ran, ["redo"]);
});

test("with text selected the format menu holds the other marks and the lists", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { commentScope: "selection", ordered: true },
    onRun: (name) => ran.push(name),
  });
  await click(view.button("More formatting"));
  assert.equal(view.bar.querySelectorAll("[role='menu'] [role='group']").length, 2);
  assert.deepEqual(
    on(view).filter((name) => !/^(Text|H\d|Code),/.test(name)),
    ["Strikethrough", "Inline code", "Bulleted list", "Numbered list", "Task list"],
  );
  const item = (name) => entries(view).find(([label]) => label === name)[1];
  assert.equal(item("Numbered list").getAttribute("aria-checked"), "true");
  assert.equal(item("Task list").getAttribute("aria-checked"), "false");
  await click(item("Bulleted list"));
  assert.deepEqual(ran, ["bullet"]);
});

test("the lists are in Insert, and show which one applies", async (t) => {
  const ran = [];
  const view = await renderBar(t, {
    format: { task: true },
    onRun: (name) => ran.push(name),
  });
  await click(view.button("Insert"));
  const task = entries(view).find(([name]) => name === "Task list")[1];
  assert.equal(task.getAttribute("role"), "menuitemcheckbox");
  assert.equal(task.getAttribute("aria-checked"), "true");
  const bullet = entries(view).find(([name]) => name === "Bulleted list")[1];
  assert.equal(bullet.getAttribute("aria-checked"), "false");
  // A hairline sets the lists off from what Insert adds: the first list only.
  assert.deepEqual(
    entries(view)
      .filter(([, item]) => item.classList.contains("starts-group"))
      .map(([name]) => name),
    ["Bulleted list"],
  );
  await click(entries(view).find(([name]) => name === "Bulleted list")[1]);
  assert.deepEqual(ran, ["bullet"]);
  assert.equal(view.bar.querySelector("[role='menu']"), null, "a pick closes the menu");
});
