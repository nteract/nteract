import assert from "node:assert/strict";
import { test } from "node:test";
import { sheetScroll } from "./phone-sheet.ts";

test("text clear of the sheet and the header doesn't scroll", () => {
  assert.equal(sheetScroll({ anchor: { top: 100, bottom: 120 }, sheetTop: 300, top: 48 }), 0);
});

test("text behind the sheet scrolls up to just above it", () => {
  assert.equal(sheetScroll({ anchor: { top: 320, bottom: 340 }, sheetTop: 300, top: 48 }), 52);
});

test("text above the visible top scrolls down to it", () => {
  assert.equal(sheetScroll({ anchor: { top: 20, bottom: 40 }, sheetTop: 300, top: 48 }), -40);
});

test("text taller than the space keeps its first line in view", () => {
  assert.equal(sheetScroll({ anchor: { top: 100, bottom: 600 }, sheetTop: 300, top: 48 }), 40);
});
