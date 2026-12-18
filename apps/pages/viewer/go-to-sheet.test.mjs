import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_SHEET_VIEWS,
  goToSheetEffects,
  goToSheetTransition,
  initialGoToSheet,
} from "./go-to-sheet.ts";

const EVENTS = ["opened", "more", "back", "closed"];
// [view][event] → the next view.
const NEXT = {
  list: { opened: "list", more: "more", back: "list", closed: "list" },
  more: { opened: "list", more: "more", back: "list", closed: "list" },
};
const EFFECTS = {
  list: { more: ["focusBack"] },
  more: { back: ["focusMore"] },
};

test("the sheet opens on the list", () => {
  assert.deepEqual(initialGoToSheet(), { view: "list" });
});

test("every view takes every event", () => {
  for (const view of GO_TO_SHEET_VIEWS)
    for (const type of EVENTS) {
      const state = { view };
      const next = goToSheetTransition(state, { type });
      assert.equal(next.view, NEXT[view][type], `${view} + ${type}`);
      if (next.view === view) assert.equal(next, state, `${view} + ${type} keeps the state`);
      assert.deepEqual(
        goToSheetEffects(state, next, { type }),
        EFFECTS[view][type] ?? [],
        `${view} + ${type} effects`,
      );
    }
});

test("an unknown event changes nothing", () => {
  const state = { view: "more" };
  assert.equal(goToSheetTransition(state, { type: "other" }), state);
  assert.equal(goToSheetTransition(state, null), state);
});

test("More, close and open again lands on the list", () => {
  let state = initialGoToSheet();
  for (const type of ["opened", "more", "closed", "opened"])
    state = goToSheetTransition(state, { type });
  assert.equal(state.view, "list");
});
