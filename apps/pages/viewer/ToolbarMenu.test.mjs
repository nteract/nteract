import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  innerWidth: 1280,
  innerHeight: 900,
  requestAnimationFrame: dom.window.requestAnimationFrame,
  cancelAnimationFrame: dom.window.cancelAnimationFrame,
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
  entryPoints: [fileURLToPath(new URL("./ToolbarMenu.tsx", import.meta.url))],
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
const { ToolbarMenu } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const item = (label, props) =>
  createElement("button", { key: label, type: "button", ...props }, label);

function renderMenu(t, items) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        ToolbarMenu,
        { label: "Format", className: "", menuClassName: "", trigger: "Format" },
        () => items,
      ),
    ),
  );
  t.after(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host.querySelector("button");
}

test("the menu holds focus as soon as it shows, with no frame between", (t) => {
  const trigger = renderMenu(t, [
    item("Text", { "aria-checked": false }),
    item("Heading", { "aria-checked": true }),
  ]);
  act(() => trigger.click());
  assert.equal(document.activeElement.textContent, "Heading");
});

test("a menu with nothing checked focuses its first enabled item", (t) => {
  const trigger = renderMenu(t, [item("Image", { disabled: true }), item("Table")]);
  act(() => trigger.click());
  assert.equal(document.activeElement.textContent, "Table");
});

test("focus moved after the menu shows stays where it was put", async (t) => {
  const trigger = renderMenu(t, [item("Text")]);
  const editor = document.createElement("textarea");
  document.body.append(editor);
  t.after(() => editor.remove());
  act(() => trigger.click());
  act(() => editor.focus());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  assert.equal(document.activeElement, editor);
  assert.equal(document.querySelector('[role="menu"]'), null);
});
