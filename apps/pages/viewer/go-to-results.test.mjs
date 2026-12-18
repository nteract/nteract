import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_GROUP_ROWS,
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
