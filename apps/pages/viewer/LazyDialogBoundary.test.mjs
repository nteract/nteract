import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createElement, lazy } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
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

test("LazyDialogBoundary catches a rejected lazy chunk with a scoped alert and Dismiss calls onClose", async () => {
  const Broken = lazy(() => Promise.reject(new Error("chunk 404")));
  let closed = 0;
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  const origError = console.error;
  console.error = () => {};
  try {
    await act(async () => {
      root.render(
        createElement(
          LazyDialogBoundary,
          { label: "the page switcher", onClose: () => closed++ },
          createElement(Broken),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  } finally {
    console.error = origError;
  }

  const alert = host.querySelector('[role="alert"]');
  assert.ok(alert, "renders a scoped warning notice");
  assert.match(alert.textContent, /Couldn't load the page switcher/);
  const dismiss = [...alert.querySelectorAll("button")].find((b) => b.textContent === "Dismiss");
  assert.ok(dismiss, "renders Dismiss button");
  await act(async () => {
    dismiss.click();
  });
  assert.equal(closed, 1, "Dismiss invokes onClose so opener state is not stranded");
  await act(() => root.unmount());
});
