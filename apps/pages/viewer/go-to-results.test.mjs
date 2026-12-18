import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_GROUP_ROWS,
  goToExpandedEffects,
  goToExpandedTransition,
  goToGroupRows,
  goToTitles,
  initialGoToExpanded,
} from "./go-to-results.ts";

test("nothing is expanded at first", () => {
  assert.deepEqual(initialGoToExpanded(), { query: "", groups: [] });
});

test("typing other text collapses every group; the same text changes nothing", () => {
  const state = { query: "roll", groups: ["titles", "text"] };
  assert.equal(goToExpandedTransition(state, { type: "typed", query: "roll" }), state);
  assert.deepEqual(goToExpandedTransition(state, { type: "typed", query: "rollo" }), {
    query: "rollo",
    groups: [],
  });
});

test("Show all expands its group for the text it was chosen under", () => {
  let state = initialGoToExpanded();
  state = goToExpandedTransition(state, { type: "typed", query: "roll" });
  state = goToExpandedTransition(state, { type: "expand", query: "roll", group: "titles" });
  assert.deepEqual(state, { query: "roll", groups: ["titles"] });
  assert.equal(
    goToExpandedTransition(state, { type: "expand", query: "roll", group: "titles" }),
    state,
    "expanding an expanded group changes nothing",
  );
  state = goToExpandedTransition(state, { type: "expand", query: "roll", group: "page" });
  assert.deepEqual(state.groups, ["titles", "page"]);
  // A choice made under text the state has not seen starts from that text.
  assert.deepEqual(goToExpandedTransition(state, { type: "expand", query: "x", group: "text" }), {
    query: "x",
    groups: ["text"],
  });
});

test("opening collapses every group, also for the text that was there", () => {
  const state = { query: "roll", groups: ["titles", "text"] };
  const opened = goToExpandedTransition(state, { type: "opened" });
  assert.deepEqual(opened, initialGoToExpanded());
  assert.equal(goToExpandedTransition(opened, { type: "opened" }), opened);
  // The same text typed after the open is new text.
  assert.deepEqual(goToExpandedTransition(opened, { type: "typed", query: "roll" }), {
    query: "roll",
    groups: [],
  });
});

test("every event from every kind of state", () => {
  const states = [
    initialGoToExpanded(),
    { query: "roll", groups: [] },
    { query: "roll", groups: ["titles"] },
    { query: "roll", groups: ["titles", "page", "text"] },
  ];
  for (const state of states) {
    assert.deepEqual(goToExpandedTransition(state, { type: "opened" }), { query: "", groups: [] });
    for (const query of ["roll", "other"])
      assert.deepEqual(goToExpandedTransition(state, { type: "typed", query }), {
        query,
        groups: query === state.query ? state.groups : [],
      });
    for (const group of ["titles", "page", "text"]) {
      const event = { type: "expand", query: "roll", group };
      const next = goToExpandedTransition(state, event);
      assert.equal(next.query, "roll");
      assert.ok(next.groups.includes(group));
      const kept = state.query === "roll" ? state.groups : [];
      assert.deepEqual(
        next.groups,
        kept.includes(group) ? kept : [...kept, group],
        JSON.stringify([state, event]),
      );
    }
  }
});

test("Show all sends focus to the first row it reveals; nothing else moves focus", () => {
  const state = { query: "roll", groups: [] };
  const expand = { type: "expand", query: "roll", group: "text" };
  const next = goToExpandedTransition(state, expand);
  assert.deepEqual(goToExpandedEffects(state, next, expand), [
    { type: "focusRow", group: "text", index: GO_TO_GROUP_ROWS },
  ]);
  // An expanded group expanded again changes nothing.
  assert.deepEqual(goToExpandedEffects(next, goToExpandedTransition(next, expand), expand), []);
  for (const event of [{ type: "opened" }, { type: "typed", query: "other" }])
    assert.deepEqual(goToExpandedEffects(next, goToExpandedTransition(next, event), event), []);
});

test("an unknown event changes nothing", () => {
  const state = initialGoToExpanded();
  assert.equal(goToExpandedTransition(state, { type: "other" }), state);
  assert.equal(goToExpandedTransition(state, null), state);
});

test("a group shows three rows until it is expanded", () => {
  const rows = [1, 2, 3, 4, 5];
  assert.equal(GO_TO_GROUP_ROWS, 3);
  assert.deepEqual(goToGroupRows(rows, false), { rows: [1, 2, 3], total: 5, hidden: 2 });
  assert.deepEqual(goToGroupRows(rows, true), { rows, total: 5, hidden: 0 });
  assert.deepEqual(goToGroupRows([1, 2, 3], false), { rows: [1, 2, 3], total: 3, hidden: 0 });
  assert.deepEqual(goToGroupRows([], false), { rows: [], total: 0, hidden: 0 });
});

test("titles list Pages and Projects, best match first", () => {
  const pages = [
    { title: "Weekly rollout notes" },
    { title: "Rollout checklist" },
    { title: "Trollout plan" },
    { title: null },
  ];
  const projects = [{ title: "Rollout" }, { title: "Search beta" }];
  const names = (query) =>
    goToTitles(pages, projects, query).map((row) =>
      row.kind === "page" ? row.page.title : `Project ${row.project.title}`,
    );
  assert.deepEqual(names(" ROLLOUT "), [
    "Rollout checklist",
    "Project Rollout",
    "Weekly rollout notes",
    "Trollout plan",
  ]);
  assert.deepEqual(names("untitled"), [null]);
  assert.deepEqual(names("nothing here"), []);
  assert.deepEqual(names("  "), []);
});
