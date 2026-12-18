import test from "node:test";
import assert from "node:assert/strict";
import {
  pageScroller,
  pageScrollRange,
  pageScrollTop,
  scrollPageBy,
  scrollPageTo,
} from "./page-scroller.ts";

function fakeDocument({ overflowY, main = true }) {
  const calls = [];
  const box = {
    scrollTop: 120,
    scrollHeight: 1500,
    clientHeight: 374,
    scrollTo: (options) => calls.push(["box.scrollTo", options.top, options.behavior]),
    scrollBy: (x, y) => calls.push(["box.scrollBy", y]),
  };
  const win = {
    scrollY: 40,
    innerHeight: 772,
    getComputedStyle: () => ({ overflowY }),
    scrollTo: (options) => calls.push(["window.scrollTo", options.top, options.behavior]),
    scrollBy: (x, y) => calls.push(["window.scrollBy", y]),
  };
  const doc = {
    defaultView: win,
    documentElement: { scrollHeight: 3000 },
    querySelector: () => (main ? box : null),
  };
  return { doc, box, calls };
}

test("on a phone the Page's own box is the scroller", () => {
  const { doc, box, calls } = fakeDocument({ overflowY: "auto" });
  assert.equal(pageScroller(doc), box);
  assert.equal(pageScrollTop(doc), 120);
  assert.equal(pageScrollRange(doc), 1500 - 374);
  scrollPageTo(300, "instant", doc);
  scrollPageBy(-25, doc);
  assert.deepEqual(calls, [
    ["box.scrollTo", 300, "instant"],
    ["box.scrollBy", -25],
  ]);
});

test("elsewhere the window scrolls the Page", () => {
  const { doc, calls } = fakeDocument({ overflowY: "visible" });
  assert.equal(pageScroller(doc), null);
  assert.equal(pageScrollTop(doc), 40);
  assert.equal(pageScrollRange(doc), 3000 - 772);
  scrollPageTo(300, "smooth", doc);
  scrollPageBy(10, doc);
  assert.deepEqual(calls, [
    ["window.scrollTo", 300, "smooth"],
    ["window.scrollBy", 10],
  ]);
});

test("with no Page open the window is the scroller", () => {
  const { doc } = fakeDocument({ overflowY: "auto", main: false });
  assert.equal(pageScroller(doc), null);
  assert.equal(pageScrollTop(doc), 40);
});
