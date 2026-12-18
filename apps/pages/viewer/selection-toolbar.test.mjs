import test from "node:test";
import assert from "node:assert/strict";
import {
  sameToolbarPlacement,
  selectionToolbarPlacement,
  selectionToolbarPosition,
} from "./selection-toolbar.ts";

const fixture = {
  start: { left: 400, right: 400, top: 300, bottom: 324 },
  end: { left: 600, right: 600, top: 300, bottom: 324 },
  width: 480,
  height: 48,
  viewport: { left: 0, top: 64, right: 1200, bottom: 800 },
};

test("selection toolbar centers above text without overlapping it", () => {
  const result = selectionToolbarPosition(fixture);
  assert.deepEqual(result, { left: 260, top: 242 });
  assert.ok(result.top + fixture.height < fixture.start.top);
});

test("selection near the page bar places the toolbar below the entire range", () => {
  const result = selectionToolbarPosition({
    ...fixture,
    start: { ...fixture.start, top: 80, bottom: 104 },
    end: { ...fixture.end, top: 128, bottom: 152 },
  });
  assert.deepEqual(result, { left: 260, top: 162 });
});

test("selection at either horizontal edge keeps all controls in the viewport", () => {
  for (const x of [-40, 30, 1190, 1300]) {
    const result = selectionToolbarPosition({
      ...fixture,
      start: { ...fixture.start, left: x },
      end: { ...fixture.end, right: x + 10 },
    });
    assert.ok(result.left >= 12);
    assert.ok(result.left + fixture.width <= 1188);
  }
});

test("partially offscreen or viewport-filling selections have no position beside them", () => {
  assert.equal(
    selectionToolbarPosition({ ...fixture, start: { ...fixture.start, top: 40 } }),
    null,
  );
  assert.equal(
    selectionToolbarPosition({ ...fixture, end: { ...fixture.end, bottom: 820 } }),
    null,
  );
  assert.equal(
    selectionToolbarPosition({
      ...fixture,
      start: { ...fixture.start, top: 80 },
      end: { ...fixture.end, bottom: 780 },
    }),
    null,
  );
});

test("narrow or unavailable geometry has no position", () => {
  assert.equal(selectionToolbarPosition({ ...fixture, width: 1400 }), null);
  assert.equal(selectionToolbarPosition({ ...fixture, height: 0 }), null);
  assert.equal(
    selectionToolbarPosition({ ...fixture, start: { ...fixture.start, top: NaN } }),
    null,
  );
});

test("visual viewport offsets still constrain the entire toolbar", () => {
  const viewport = { left: 100, top: 150, right: 900, bottom: 650 };
  const result = selectionToolbarPosition({ ...fixture, viewport });
  assert.ok(result.left >= viewport.left + 12);
  assert.ok(result.left + fixture.width <= viewport.right - 12);
  assert.ok(result.top >= viewport.top + 12);
  assert.ok(result.top + fixture.height <= viewport.bottom - 12);
});

// A selection inside a code block: lines 24px tall, the block from 280 to 520.
const inCode = (line, block = { top: 280, bottom: 520 }) => ({
  ...fixture,
  start: { ...fixture.start, top: line, bottom: line + 24 },
  end: { ...fixture.end, top: line, bottom: line + 24 },
  block,
});

test("a selection in a code block puts the toolbar outside the block, at the nearer edge", () => {
  // Near the top: above the block, clear of its first lines and its controls.
  const upper = selectionToolbarPosition(inCode(330));
  assert.deepEqual(upper, { left: 260, top: 222 });
  assert.ok(upper.top + fixture.height < 280);
  // Near the bottom: below the block.
  assert.deepEqual(selectionToolbarPosition(inCode(480)), { left: 260, top: 530 });
});

test("a code block edge without room gives way to the other edge, then to the selection", () => {
  // The block starts under the page bar: no room above it, so below.
  assert.deepEqual(selectionToolbarPosition(inCode(120, { top: 90, bottom: 400 })), {
    left: 260,
    top: 410,
  });
  // The block runs past the viewport's end: the nearer edge is out of reach.
  assert.deepEqual(selectionToolbarPosition(inCode(600, { top: 280, bottom: 1400 })), {
    left: 260,
    top: 222,
  });
  // Neither edge is in view: beside the selection, as in prose.
  assert.deepEqual(
    selectionToolbarPosition(inCode(400, { top: -300, bottom: 1400 })),
    selectionToolbarPosition({ ...inCode(400), block: undefined }),
  );
  // A box that couldn't be measured changes nothing.
  assert.deepEqual(
    selectionToolbarPosition(inCode(400, { top: NaN, bottom: NaN })),
    selectionToolbarPosition({ ...inCode(400), block: undefined }),
  );
});

// A selection spanning `top` to `bottom`, in a view that runs from 64 to 800.
const spanning = (top, bottom) => ({
  ...fixture,
  start: { ...fixture.start, top, bottom: top + 24 },
  end: { ...fixture.end, top: bottom - 24, bottom },
});

test("a selection in view keeps the toolbar beside it", () => {
  assert.deepEqual(selectionToolbarPlacement(fixture), {
    state: "beside",
    ...selectionToolbarPosition(fixture),
  });
});

test("measured rectangles place the toolbar through their getters", () => {
  // As a browser's DOMRect: nothing is an own property.
  class Rect {
    #box;
    constructor(box) {
      this.#box = box;
    }
    get left() {
      return this.#box.left;
    }
    get right() {
      return this.#box.right;
    }
    get top() {
      return this.#box.top;
    }
    get bottom() {
      return this.#box.bottom;
    }
  }
  assert.deepEqual(
    selectionToolbarPlacement({
      ...fixture,
      start: new Rect(fixture.start),
      end: new Rect(fixture.end),
    }),
    selectionToolbarPlacement(fixture),
  );
});

test("a selection scrolled out of view sends the toolbar away at either edge", () => {
  const away = { state: "away" };
  for (const [top, bottom] of [
    [-2000, -1976],
    [-60, 40],
    [40, 64], // Ends exactly at the page bar's lower edge.
    [800, 824], // Starts exactly at the bottom edge.
    [3000, 3024],
  ])
    assert.deepEqual(selectionToolbarPlacement(spanning(top, bottom)), away, `${top}-${bottom}`);
  // A code block still in view doesn't hold the toolbar for lines that left.
  assert.deepEqual(
    selectionToolbarPlacement({ ...spanning(20, 44), block: { top: 0, bottom: 500 } }),
    away,
  );
});

test("a selection partly past an edge keeps the toolbar beside the part in view", () => {
  // Under the page bar: below what is left of it.
  assert.deepEqual(selectionToolbarPlacement(spanning(40, 120)), {
    state: "beside",
    left: 260,
    top: 130,
  });
  // Past the bottom: above its first line.
  assert.deepEqual(selectionToolbarPlacement(spanning(700, 1400)), {
    state: "beside",
    left: 260,
    top: 642,
  });
});

test("a selection that fills the view keeps the toolbar at the top of the view", () => {
  for (const [top, bottom] of [
    [-500, 2000],
    [80, 780],
  ])
    assert.deepEqual(selectionToolbarPlacement(spanning(top, bottom)), {
      state: "beside",
      left: 260,
      top: 76,
    });
});

test("unusable geometry keeps the toolbar reachable in its corner", () => {
  const corner = { state: "corner" };
  assert.deepEqual(selectionToolbarPlacement({ ...fixture, width: 1400 }), corner);
  assert.deepEqual(selectionToolbarPlacement({ ...fixture, width: 0 }), corner);
  assert.deepEqual(
    selectionToolbarPlacement({ ...fixture, start: { ...fixture.start, top: NaN } }),
    corner,
  );
  // Too little height for the toolbar and its margins.
  assert.deepEqual(
    selectionToolbarPlacement({
      ...spanning(70, 94),
      viewport: { ...fixture.viewport, bottom: 130 },
    }),
    corner,
  );
});

test("placements are the same only in the same state and place", () => {
  const placements = [
    { state: "idle" },
    { state: "away" },
    { state: "corner" },
    { state: "beside", left: 1, top: 2 },
    { state: "beside", left: 1, top: 3 },
    { state: "beside", left: 2, top: 2 },
  ];
  placements.forEach((a, i) =>
    placements.forEach((b, j) => assert.equal(sameToolbarPlacement(a, { ...b }), i === j)),
  );
});
