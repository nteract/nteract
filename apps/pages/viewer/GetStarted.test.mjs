import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

// The screen with the editor chunk replaced: `drawStarterPreview` records
// what it was asked to draw in `globalThis.__previews`.
const require = createRequire(import.meta.url);
const bundled = await build({
  entryPoints: [fileURLToPath(new URL("./GetStarted.tsx", import.meta.url))],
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
        b.onResolve({ filter: /page-editor\.ts$/ }, () => ({ path: "editor", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export function drawStarterPreview(host, input) {
            if (globalThis.__previewFails) throw new Error("fixture draw failure");
            const drawn = { host, input, flags: [input.agent.flag], closed: false };
            globalThis.__previews.push(drawn);
            host.textContent = input.title;
            return { paint: (agent) => drawn.flags.push(agent.flag), close: () => { drawn.closed = true; } };
          }`,
        }));
      },
    },
  ],
});
const { default: GetStarted } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((r, x) => {
    resolve = r;
    reject = x;
  });
  return { promise, resolve, reject };
}
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

async function screen(t, { offers, account } = {}) {
  const dom = new JSDOM("<main></main>", { url: "https://pages.test/" });
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    CSS: { escape: (value) => value.replace(/[^\w-]/g, "\\$&") },
    IS_REACT_ACT_ENVIRONMENT: true,
    __previews: [],
    __previewFails: false,
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  const requests = [],
    copies = [],
    asked = [];
  let blank = 0;
  t.mock.method(globalThis, "fetch", (url) => {
    asked.push(String(url));
    requests.push(deferred());
    return requests.at(-1).promise;
  });
  const host = dom.window.document.querySelector("main"),
    root = createRoot(host);
  const render = (props = {}) =>
    act(() =>
      root.render(
        createElement(GetStarted, {
          fallback: createElement("p", { className: "fallback" }, "Start a page."),
          onCopy: (id) => {
            const copy = { id, ...deferred() };
            copies.push(copy);
            return copy.promise;
          },
          onBlank: () => blank++,
          account,
          ...props,
        }),
      ),
    );
  await render();
  const ui = {
    host,
    request: requests[0],
    requests,
    copies,
    asked,
    render,
    blank: () => blank,
    tabs: () => [...host.querySelectorAll('[role="tab"]')],
    copy: () =>
      [...host.querySelectorAll("button")].find((b) => /cop(y|ying)/i.test(b.textContent)),
    key: (key) =>
      act(() =>
        host
          .querySelector('[role="tablist"]')
          .dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true })),
      ),
    close: async () => {
      await act(() => root.unmount());
      dom.window.close();
    },
  };
  if (offers) {
    await act(() => ui.request.resolve(Response.json(offers)));
    await settle();
  }
  return ui;
}

for (const [label, response] of [
  ["empty", () => Response.json([])],
  ["malformed", () => Response.json({ starters: ["weekly"] })],
]) {
  test(`an ${label} starter list ends the screen with the library's own empty state`, async (t) => {
    const ui = await screen(t);
    try {
      assert.deepEqual(ui.asked, ["/api/starters"]);
      await act(() => ui.request.resolve(response()));
      assert.equal(ui.host.querySelector(".fallback")?.textContent, "Start a page.");
      assert.equal(globalThis.__previews.length, 0);
    } finally {
      await ui.close();
    }
  });
}

test("the steps and both actions show while the starter list loads", async (t) => {
  const ui = await screen(t);
  try {
    assert.ok(ui.host.querySelector('a[href="/connect"]'));
    assert.ok([...ui.host.querySelectorAll("button")].some((b) => b.textContent === "Blank Page"));
    assert.equal(ui.host.querySelector(".fallback"), null);
    assert.equal(ui.tabs().length, 0);
    assert.equal(ui.copy(), undefined);
    const place = ui.host.querySelector(".get-started-preview");
    assert.equal(place.getAttribute("aria-busy"), "true");
    assert.ok(place.querySelector(".nb-skeleton"));
    await act(() => ui.request.resolve(Response.json([{ id: "weekly" }])));
    await settle();
    assert.equal(ui.tabs().length, 1);
    assert.equal(ui.host.querySelector(".get-started-preview"), place, "one element throughout");
  } finally {
    await ui.close();
  }
});

test("a starter list that fails keeps the screen and asks again on request", async (t) => {
  const ui = await screen(t);
  const retry = () =>
    [...ui.host.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  try {
    await act(() => ui.request.resolve(new Response(null, { status: 503 })));
    await settle();
    assert.equal(ui.host.querySelector(".fallback"), null);
    assert.ok(ui.host.querySelector('a[href="/connect"]'));
    assert.ok([...ui.host.querySelectorAll("button")].some((b) => b.textContent === "Blank Page"));
    assert.equal(ui.host.querySelector('[role="alert"]').textContent, "The examples didn’t load.");
    assert.equal(ui.tabs().length, 0);
    assert.equal(ui.copy(), undefined);
    await act(() => retry().click());
    assert.equal(ui.asked.length, 2);
    assert.equal(retry(), undefined);
    const place = ui.host.querySelector(".get-started-preview");
    assert.equal(place.getAttribute("aria-busy"), "true");
    assert.equal(document.activeElement, place);
    await act(() => ui.requests[1].reject(new TypeError("Failed to fetch")));
    await settle();
    await act(() => retry().click());
    await act(() => ui.requests[2].resolve(Response.json([{ id: "weekly" }])));
    await settle();
    assert.equal(ui.tabs().length, 1);
    assert.equal(globalThis.__previews[0].input.title, "Signups by week");
    assert.equal(document.activeElement, place, "focus stays through the answer");
  } finally {
    await ui.close();
  }
});

test("Pages in Trash get one line that links there", async (t) => {
  const ui = await screen(t, { offers: [{ id: "weekly" }] });
  try {
    assert.equal(ui.host.querySelector('a[href="/trash"]'), null);
    await ui.render({ trashed: 4 });
    assert.equal(ui.host.querySelector('a[href="/trash"]').textContent, "4 in Trash");
  } finally {
    await ui.close();
  }
});

test("the screen shows the steps, both actions, and one tab per offered starter", async (t) => {
  const ui = await screen(t, {
    offers: [{ id: "weekly" }, { id: "trip" }],
    account: { principal: "user:1", displayName: "Maya Okafor" },
  });
  try {
    const text = ui.host.textContent;
    assert.match(text, /Get started/);
    assert.match(text, /Pages are documents you and your agents write together\./);
    assert.deepEqual(
      [...ui.host.querySelectorAll(".get-started-steps > li")].map((li) => li.firstChild.data),
      ["Connect your agent", "Run it where your work is", "Ask it to make a Page"],
    );
    assert.match(text, /to visualize, explain, or explore with you\./);
    assert.equal(ui.host.querySelector('a[href="/connect"]').textContent, "Connect your agent");
    // Pages has no agent of its own, so no control offers to ask one.
    for (const control of ui.host.querySelectorAll("button, a"))
      assert.doesNotMatch(control.textContent, /\bask\b/i);
    assert.deepEqual(
      ui.tabs().map((tab) => [tab.textContent, tab.getAttribute("aria-selected"), tab.tabIndex]),
      [
        ["Weekly review", "true", 0],
        ["Trip plan", "false", -1],
      ],
    );
    const panel = ui.host.querySelector('[role="tabpanel"]');
    assert.equal(panel.getAttribute("aria-labelledby"), ui.tabs()[0].id);
    assert.equal(ui.tabs()[0].getAttribute("aria-controls"), panel.id);
    assert.match(panel.textContent, /“Make a Page on last month’s signups/);
    assert.match(panel.textContent, /Reads signups\.csv in your folder/);
    const [drawn] = globalThis.__previews;
    assert.equal(drawn.input.title, "Signups by week");
    assert.deepEqual(drawn.input.agent, { flag: "Maya’s agent", principal: "user:1" });
    assert.deepEqual(
      drawn.input.parts.map((part) => part.kind),
      ["view", "markdown", "dataframe", "markdown"],
    );
    await act(() =>
      [...ui.host.querySelectorAll("button")].find((b) => b.textContent === "Blank Page").click(),
    );
    assert.equal(ui.blank(), 1);
  } finally {
    await ui.close();
  }
});

test("a tab and the arrow keys swap the prompt and the preview together", async (t) => {
  const ui = await screen(t, { offers: [{ id: "weekly" }, { id: "trip" }, { id: "meeting" }] });
  try {
    await act(() => ui.tabs()[1].click());
    await settle();
    assert.equal(ui.tabs()[1].getAttribute("aria-selected"), "true");
    assert.match(ui.host.textContent, /three days on the coast/);
    assert.equal(globalThis.__previews[0].closed, true);
    assert.equal(globalThis.__previews[1].input.title, "Three days by the coast");
    await ui.key("ArrowRight");
    await settle();
    assert.equal(ui.tabs()[2].getAttribute("aria-selected"), "true");
    assert.equal(document.activeElement, ui.tabs()[2]);
    await ui.key("ArrowRight");
    await settle();
    assert.equal(ui.tabs()[0].getAttribute("aria-selected"), "true");
    await ui.key("End");
    await settle();
    assert.equal(ui.tabs()[2].getAttribute("aria-selected"), "true");
    assert.equal(globalThis.__previews.at(-1).input.title, "Monday sync");
  } finally {
    await ui.close();
  }
});

test("a deployment's own Markdown is previewed without the example request", async (t) => {
  const ui = await screen(t, { offers: [{ id: "meeting", markdown: "# Ours" }, { id: "trip" }] });
  try {
    assert.equal(ui.host.querySelector(".get-started-ask"), null);
    assert.deepEqual(globalThis.__previews[0].input.parts, [
      { kind: "markdown", markdown: "# Ours" },
    ]);
    // The example's title names the example's content, not the deployment's.
    assert.equal(globalThis.__previews[0].input.title, "Meeting notes");
    await act(() => ui.tabs()[1].click());
    assert.ok(ui.host.querySelector(".get-started-ask"));
  } finally {
    await ui.close();
  }
});

test("the caret's flag follows the account without redrawing the preview", async (t) => {
  const ui = await screen(t, { offers: [{ id: "weekly" }] });
  try {
    assert.deepEqual(globalThis.__previews[0].flags, ["Your agent"]);
    await ui.render({ account: { principal: "user:1", displayName: "Sam" } });
    assert.equal(globalThis.__previews.length, 1);
    assert.equal(globalThis.__previews[0].flags.at(-1), "Sam’s agent");
  } finally {
    await ui.close();
  }
});

test("a preview that can't draw says so and draws again on request", async (t) => {
  const ui = await screen(t);
  try {
    globalThis.__previewFails = true;
    await act(() => ui.request.resolve(Response.json([{ id: "weekly" }])));
    await settle();
    assert.match(ui.host.textContent, /The preview didn’t load/);
    assert.ok(ui.copy(), "a copy can still be opened");
    globalThis.__previewFails = false;
    await act(() =>
      [...ui.host.querySelectorAll("button")].find((b) => b.textContent === "Try again").click(),
    );
    await settle();
    assert.doesNotMatch(ui.host.textContent, /The preview didn’t load/);
    assert.equal(globalThis.__previews.length, 1);
  } finally {
    await ui.close();
  }
});

test("a double click opens one copy; a copy that throws can be tried again", async (t) => {
  const ui = await screen(t, { offers: [{ id: "weekly" }, { id: "trip" }] });
  try {
    await act(() => {
      ui.copy().click();
      ui.copy().click();
    });
    await act(() => ui.copy().click());
    assert.deepEqual(
      ui.copies.map((copy) => copy.id),
      ["weekly"],
    );
    assert.match(ui.copy().textContent, /Opening a copy/);
    await act(() => ui.copies[0].reject(new Error("fixture")));
    assert.match(ui.host.textContent, /That copy didn’t open\. Try again\./);
    assert.equal(ui.copy().textContent, "Open a copy of this Page");
    await act(() => ui.copy().click());
    assert.equal(ui.copies.length, 2);
    await act(() => ui.copies[1].resolve());
    assert.doesNotMatch(ui.host.textContent, /That copy didn’t open/);
  } finally {
    await ui.close();
  }
});
