import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { ListingEmptyState } from "./EmptyStateArt.tsx";

const require = createRequire(import.meta.url);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("./StarterCards.tsx", import.meta.url))],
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
const { default: StarterCards } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function picker(t) {
  const dom = new JSDOM("<main></main>", { url: "https://pages.test/" });
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  const request = deferred(),
    creation = deferred(),
    clicked = [];
  t.mock.method(globalThis, "fetch", () => request.promise);
  const host = dom.window.document.querySelector("main"),
    root = createRoot(host);
  await act(() =>
    root.render(
      createElement(StarterCards, {
        fallback: createElement(
          ListingEmptyState,
          { className: "library-state", captionClassName: "library-empty" },
          "Start a page and write together.",
        ),
        onChoose: (id) => {
          clicked.push(id);
          return creation.promise;
        },
      }),
    ),
  );
  return {
    host,
    request,
    creation,
    clicked,
    close: async () => {
      await act(() => root.unmount());
      dom.window.close();
    },
  };
}
for (const [label, response] of [
  ["disabled", Response.json([])],
  ["unavailable", new Response(null, { status: 503 })],
]) {
  test("a " + label + " picker waits before showing the shared library fallback", async (t) => {
    const ui = await picker(t);
    try {
      assert.equal(ui.host.childElementCount, 0);
      await act(() => ui.request.resolve(response));
      assert.equal(
        ui.host.querySelector(".pages-empty .library-empty")?.textContent,
        "Start a page and write together.",
      );
    } finally {
      await ui.close();
    }
  });
}
test("only the chosen starter reports progress until creation settles", async (t) => {
  const ui = await picker(t);
  try {
    await act(() => ui.request.resolve(Response.json(["focus", "dashboard"])));
    const buttons = [...ui.host.querySelectorAll("button")];
    await act(() => buttons[1].click());
    assert.deepEqual(ui.clicked, ["dashboard"]);
    assert.equal(buttons[1].getAttribute("aria-busy"), "true");
    assert.match(buttons[1].textContent, /Creating Page/);
    assert.ok(buttons.every((button) => button.disabled));
    await act(() => ui.creation.resolve());
    assert.ok(buttons.every((button) => !button.disabled));
  } finally {
    await ui.close();
  }
});
