import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_GROUP_ROWS,
  GO_TO_RECENT_ALONE,
  GO_TO_RESTING_ROWS,
  goToExpandedEffects,
  goToResting,
  goToExpandedTransition,
  goToGroupRows,
  goToTitles,
  initialGoToExpanded,
} from "./go-to-results.ts";
import { goToFacts } from "./go-to-facts.ts";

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

const NOW = Date.parse("2026-12-18T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const page = (id, minutes, extra = {}) => ({
  page_id: id,
  title: id,
  ...(minutes === null ? {} : { updated_at: ago(minutes) }),
  ...extra,
});
const ids = (rows) => rows.map((row) => row.page.page_id);
const facts = goToFacts([{ project_id: "prj_a", title: "Search beta" }]);

test("Show all in the empty field's Project group reveals from its sixth row", () => {
  const next = goToExpandedTransition(initialGoToExpanded(), {
    type: "expand",
    query: "",
    group: "project",
  });
  assert.deepEqual(next, { query: "", groups: ["project"] });
  assert.deepEqual(
    goToExpandedEffects(initialGoToExpanded(), next, {
      type: "expand",
      query: "",
      group: "project",
    }),
    [{ type: "focusRow", group: "project", index: GO_TO_RESTING_ROWS }],
  );
  assert.equal(GO_TO_RESTING_ROWS, 5);
  assert.equal(GO_TO_RECENT_ALONE, 8);
});

test("the Project group lists its Pages newest first, five until expanded", () => {
  const inProject = Array.from({ length: 12 }, (_, at) =>
    page(`p${at}`, at === 3 ? 0 : 10 + at, { project_id: "prj_a" }),
  );
  const resting = goToResting({
    pages: [],
    project: { project_id: "prj_a", pages: inProject },
    currentId: "p3",
    expanded: false,
    facts,
    now: NOW,
  });
  assert.deepEqual(ids(resting.project.rows), ["p3", "p0", "p1", "p2", "p4"]);
  assert.equal(resting.project.total, 12);
  assert.equal(resting.project.hidden, 7);
  assert.deepEqual(
    resting.project.rows.map((row) => row.detail),
    ["now", "10m", "11m", "12m", "14m"],
  );
  const open = goToResting({
    pages: [],
    project: { project_id: "prj_a", pages: inProject },
    currentId: "p3",
    expanded: true,
    facts,
    now: NOW,
  });
  assert.equal(open.project.rows.length, 12);
  assert.equal(open.project.hidden, 0);
});

test("a Project listing's rows from another Project never show in its group", () => {
  const resting = goToResting({
    pages: [],
    project: {
      project_id: "prj_a",
      pages: [page("a", 1, { project_id: "prj_a" }), page("b", 1, { project_id: "prj_b" })],
    },
    currentId: null,
    expanded: false,
    facts,
    now: NOW,
  });
  assert.deepEqual(ids(resting.project.rows), ["a"]);
});

test("Recent leaves out the open Page and every Page of its Project", () => {
  const pages = [
    page("current", 0, { project_id: "prj_a" }),
    page("sibling", 1, { project_id: "prj_a" }),
    page("mine", 2),
    page("shared", 3, { shared: true }),
    page("elsewhere", 4, { project_id: "prj_b" }),
    page("undated", null),
    ...Array.from({ length: 10 }, (_, at) => page(`old${at}`, 600 + at)),
  ];
  const beside = goToResting({
    pages,
    // Still loading: the Project's own Pages are left out of Recent already.
    project: { project_id: "prj_a", pages: null },
    currentId: "current",
    expanded: false,
    facts,
    now: NOW,
  });
  assert.deepEqual(beside.project, { rows: [], total: 0, hidden: 0 });
  assert.deepEqual(ids(beside.recent), ["mine", "shared", "elsewhere", "old0", "old1"]);
  assert.deepEqual(
    beside.recent.map((row) => row.detail),
    [
      "Your items · 2m",
      "Shared with you · 3m",
      "Project · 4m",
      "Your items · 10h",
      "Your items · 10h",
    ],
  );
  const alone = goToResting({
    pages,
    project: null,
    currentId: "current",
    expanded: false,
    facts,
    now: NOW,
  });
  assert.equal(alone.project, null);
  assert.equal(alone.recent.length, GO_TO_RECENT_ALONE);
  assert.equal(alone.recent[0].page.page_id, "sibling");
  assert.equal(alone.recent[0].detail, "Search beta · 1m");
});

test("Pages with no readable time come last in the order given, with no age", () => {
  const resting = goToResting({
    pages: [page("x", null), page("y", null), page("z", 5)],
    project: null,
    currentId: null,
    expanded: false,
    facts,
    now: NOW,
  });
  assert.deepEqual(ids(resting.recent), ["z", "x", "y"]);
  assert.deepEqual(
    resting.recent.map((row) => row.detail),
    ["Your items · 5m", "Your items", "Your items"],
  );
  // content_updated_at wins over updated_at, as the library sorts.
  const edited = goToResting({
    pages: [page("renamed", 1, { content_updated_at: ago(90) }), page("written", 30)],
    project: null,
    currentId: null,
    expanded: false,
    facts,
    now: NOW,
  });
  assert.deepEqual(ids(edited.recent), ["written", "renamed"]);
});
