import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  WIDE_BLOCKS_STORAGE_KEY,
  widePreference,
  setWidePreference,
  createWideToggle,
  updateWideDefault,
} from "./wide-blocks.ts";

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
}

test("widePreference returns defaultWide until overridden and persists per page and block", () => {
  const storage = memoryStorage();
  assert.equal(widePreference("p1", "table:0", true, storage), true);
  assert.equal(widePreference("p1", "table:1", false, storage), false);

  setWidePreference("p1", "table:0", false, storage);
  setWidePreference("p1", "table:1", true, storage);
  assert.equal(widePreference("p1", "table:0", true, storage), false);
  assert.equal(widePreference("p1", "table:1", false, storage), true);
  assert.equal(widePreference("p2", "table:0", true, storage), true);
});

test("widePreference tolerates corrupt or throwing storage", () => {
  const broken = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
  };
  assert.equal(widePreference("p1", "view:a", false, broken), false);
  assert.doesNotThrow(() => setWidePreference("p1", "view:a", true, broken));

  const corrupt = memoryStorage();
  corrupt.setItem(WIDE_BLOCKS_STORAGE_KEY, "{not json");
  assert.equal(widePreference("p1", "view:a", true, corrupt), true);
});

test("createWideToggle toggles data-wide, aria-pressed, and persists state", () => {
  const dom = new JSDOM("<!doctype html><body><div class='block'></div></body>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const storage = memoryStorage();
    const block = dom.window.document.querySelector(".block");
    let notified = null;
    const { button, isWide } = createWideToggle({
      target: () => block,
      pageId: "p1",
      blockKey: "table:0",
      defaultWide: true,
      noun: "table",
      storage,
      onChange: (w) => {
        notified = w;
      },
    });
    assert.equal(isWide(), true);
    assert.equal(block.getAttribute("data-wide"), "true");
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.getAttribute("aria-label"), "Fit table to page width");

    button.click();
    assert.equal(isWide(), false);
    assert.equal(notified, false);
    assert.equal(block.getAttribute("data-wide"), null);
    assert.equal(button.getAttribute("aria-pressed"), "false");
    assert.equal(button.getAttribute("aria-label"), "Widen table");
    assert.equal(widePreference("p1", "table:0", true, storage), false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("updateWideDefault widens blocks without saved preference and respects explicit reader choice", () => {
  const dom = new JSDOM("<!doctype html><body><section class='df'></section></body>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const storage = memoryStorage();
    const df = dom.window.document.querySelector(".df");
    const { button, isWide } = createWideToggle({
      target: () => df,
      pageId: "p1",
      blockKey: "dataframe:s1",
      defaultWide: false,
      noun: "table",
      storage,
    });
    assert.equal(isWide(), false);
    assert.equal(df.getAttribute("data-wide"), null);

    // Async schema detection widens automatically when no override exists.
    updateWideDefault(df, true);
    assert.equal(isWide(), true);
    assert.equal(df.getAttribute("data-wide"), "true");
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.getAttribute("aria-label"), "Fit table to page width");

    // Reader explicitly collapses back to prose width; later reloads keep that choice.
    button.click();
    assert.equal(isWide(), false);
    updateWideDefault(df, true);
    assert.equal(isWide(), false);
    assert.equal(df.getAttribute("data-wide"), null);
  } finally {
    globalThis.document = prevDoc;
  }
});
