import assert from "node:assert/strict";
import test from "node:test";
import { onListingReturn } from "./listing-return.ts";

test("a mounted listing refreshes once on return, reconnect and history restoration", (t) => {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  t.mock.method(performance, "now", () => now);
  let now = 0;
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  Object.assign(globalThis, { window: win, document: doc });
  t.after(() => {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  });
  let reads = 0;
  const stop = onListingReturn(() => reads++);
  const show = (persisted) =>
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  win.dispatchEvent(new Event("focus"));
  now += 2000;
  show(false);
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new Event("online"));
  assert.equal(reads, 0);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new Event("focus"));
  show(true);
  assert.equal(reads, 1);
  now += 2000;
  show(true);
  assert.equal(reads, 2);
  now += 2000;
  win.dispatchEvent(new Event("online"));
  assert.equal(reads, 3);
  stop();
  now += 2000;
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new Event("online"));
  assert.equal(reads, 3);
});
