import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_MOVES,
  goToActiveTransition,
  goToEnterAction,
  goToEnterRow,
  goToKeyMove,
  initialGoToActive,
} from "./go-to-active.ts";

const ROWS = ["a", "b", "c"];
const on = (id) => ({ active: id });
const move = (state, to, rows = ROWS) => goToActiveTransition(state, { type: "move", to, rows });

test("no row is active at first", () => {
  assert.deepEqual(initialGoToActive(), { active: null });
});

test("every move from every row", () => {
  const expected = {
    // from: [next, previous, first, last]
    null: ["a", "c", "a", "c"],
    a: ["b", "a", "a", "c"],
    b: ["c", "a", "a", "c"],
    c: ["c", "b", "a", "c"],
    // A row that left the screen counts as no row.
    gone: ["a", "c", "a", "c"],
  };
  for (const [from, results] of Object.entries(expected)) {
    const state = on(from === "null" ? null : from);
    GO_TO_MOVES.forEach((to, index) =>
      assert.deepEqual(move(state, to), on(results[index]), `${from} ${to}`),
    );
  }
});

test("a move that changes nothing returns the same state", () => {
  const last = on("c");
  assert.equal(move(last, "next"), last);
  assert.equal(move(last, "last"), last);
  const first = on("a");
  assert.equal(move(first, "previous"), first);
});

test("with no rows, no row is active", () => {
  for (const to of GO_TO_MOVES) {
    assert.deepEqual(move(on("a"), to, []), on(null));
    const none = initialGoToActive();
    assert.equal(move(none, to, []), none);
  }
});

test("activate takes a row that is on screen, and no other", () => {
  const state = on("a");
  assert.deepEqual(goToActiveTransition(state, { type: "activate", id: "c", rows: ROWS }), on("c"));
  assert.equal(goToActiveTransition(state, { type: "activate", id: "z", rows: ROWS }), state);
  assert.equal(goToActiveTransition(state, { type: "activate", id: "a", rows: ROWS }), state);
  assert.deepEqual(
    goToActiveTransition(initialGoToActive(), { type: "activate", id: "b", rows: ROWS }),
    on("b"),
  );
});

test("rows that change keep the active row while it is on screen", () => {
  const state = on("b");
  assert.equal(goToActiveTransition(state, { type: "rows", rows: ["b", "x"] }), state);
  assert.deepEqual(goToActiveTransition(state, { type: "rows", rows: ["a", "c"] }), on(null));
  assert.deepEqual(goToActiveTransition(state, { type: "rows", rows: [] }), on(null));
  const none = initialGoToActive();
  assert.equal(goToActiveTransition(none, { type: "rows", rows: ROWS }), none);
});

test("reset clears the active row", () => {
  assert.deepEqual(goToActiveTransition(on("b"), { type: "reset" }), on(null));
  const none = initialGoToActive();
  assert.equal(goToActiveTransition(none, { type: "reset" }), none);
});

test("an unknown event changes nothing", () => {
  const state = on("b");
  assert.equal(goToActiveTransition(state, { type: "other" }), state);
  assert.equal(goToActiveTransition(state, null), state);
  assert.equal(goToActiveTransition(state, undefined), state);
});

test("Enter opens the active row, or the first result; an action row needs to be active", () => {
  const RESULTS = ["a", "b"];
  assert.equal(goToEnterRow(on("b"), ROWS, RESULTS), "b");
  assert.equal(goToEnterRow(on("b"), ROWS, []), "b");
  assert.equal(goToEnterRow(on(null), ROWS, RESULTS), "a");
  // An empty field has no results: its first row is an action on the open Page.
  assert.equal(goToEnterRow(on(null), ROWS, []), null);
  // New Page “text” is the only row: mistyped text and Enter create nothing.
  assert.equal(goToEnterRow(on(null), ["create"], []), null);
  assert.equal(goToEnterRow(on("create"), ["create"], []), "create");
  // An active row that left the screen is no row.
  assert.equal(goToEnterRow(on("gone"), ROWS, RESULTS), "a");
  assert.equal(goToEnterRow(on("gone"), ROWS, []), null);
  // A result that is not on screen is not opened.
  assert.equal(goToEnterRow(on(null), ["b", "c"], RESULTS), "b");
  assert.equal(goToEnterRow(on(null), [], RESULTS), null);
});

test("Enter with a key held: ⌘ or Ctrl opens a link in a new tab, and nothing else opens", () => {
  const KEYS = ["shiftKey", "metaKey", "ctrlKey", "altKey"];
  for (const link of [true, false]) {
    assert.equal(goToEnterAction({}, link), "open");
    // Every set of held keys.
    for (let mask = 1; mask < 16; mask++) {
      const event = Object.fromEntries(KEYS.map((key, bit) => [key, !!(mask & (1 << bit))]));
      const tab = link && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey;
      assert.equal(goToEnterAction(event, link), tab ? "tab" : null, JSON.stringify(event));
    }
  }
});

test("the arrow and page keys move; Home, End and the rest are the field's own", () => {
  assert.equal(goToKeyMove("ArrowDown"), "next");
  assert.equal(goToKeyMove("ArrowUp"), "previous");
  assert.equal(goToKeyMove("PageDown"), "last");
  assert.equal(goToKeyMove("PageUp"), "first");
  for (const key of ["Home", "End", "ArrowLeft", "ArrowRight", "Enter", "a", "Tab"])
    assert.equal(goToKeyMove(key), null, key);
  // With a key held the arrows select text or move the caret in the field.
  for (const held of ["shiftKey", "metaKey", "ctrlKey", "altKey"])
    for (const key of ["ArrowDown", "ArrowUp", "PageDown", "PageUp"])
      assert.equal(goToKeyMove(key, { [held]: true }), null, `${held} ${key}`);
  assert.equal(goToKeyMove("ArrowDown", { shiftKey: false }), "next");
});
