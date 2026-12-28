// Home's one list over the library's loaded rows and the account's Projects.
import test from "node:test";
import assert from "node:assert/strict";
import {
  homeCardRows,
  homeEntries,
  homeNote,
  isLoose,
  newPagePlace,
  pageCountLabel,
  pageSections,
  projectCovers,
  projectLine,
} from "./library-home.ts";
import { groupAccent, groupRows } from "./library-groups.ts";
import { pageRow, projectTitles } from "./listing.ts";

const id = (n) => `1a160b47-6df1-4983-81eb-${String(n).padStart(12, "0")}`;
const prj = (n) => `prj_${n}b160b47-6df1-4983-81eb-489ca5a26812`;
const at = (minutes) =>
  new Date(Date.parse("2026-12-22T12:00:00.000Z") - minutes * 60_000).toISOString();
const projects = [
  { project_id: prj(1), title: "Tide tables", role: "owner", updated_at: at(9000) },
  { project_id: prj(2), title: "Kiln log", role: "editor", updated_at: at(8000) },
  { project_id: prj(3), title: "", role: "owner", updated_at: at(30) },
];
const titles = projectTitles(projects);
/** Rows most recently active first, as list_pages orders them. */
const rows = (...items) =>
  items.map(([n, project, extra = {}]) =>
    pageRow(
      {
        page_id: id(n),
        title: `Fixture ${n}`,
        content_updated_at: at(n * 10),
        ...(project ? { project_id: prj(project) } : {}),
        ...extra,
      },
      titles,
    ),
  );
const ids = (list) => list.map((row) => row.id);

const NOW = "2026-12-22T12:00:00.000Z";
const options = { now: NOW, timeZone: "UTC", locale: "en-US" };
/** Each section as its label and its entries, a Project as `prj:<title>`. */
const outline = (home) =>
  home.sections.map((section) => [
    section.label,
    section.rows.map((entry) =>
      entry.kind === "project" ? `prj:${entry.project.title}` : entry.row.title,
    ),
  ]);

test("Home mixes Projects and loose Pages, newest activity first, under date headings", () => {
  const listed = rows(
    [1, 1],
    [2],
    [3, null, { shared: true }],
    [4, null, { shared: true, held: true }],
    [5, 2],
    [200],
    [2000, 1],
  );
  const home = homeEntries(listed, projects, options);
  assert.deepEqual(outline(home), [
    // Tide tables' newest Page was active 10 minutes ago, Fixture 2 at 20,
    // the untitled Project's record at 30, Kiln log's newest Page at 50.
    ["Today", ["prj:Tide tables", "Fixture 2", "prj:Untitled", "prj:Kiln log"]],
    ["Yesterday", ["Fixture 200"]],
  ]);
  assert.equal(home.projects, 3);
  // A Page in a Project, a shared Page and a held row are no entry.
  assert.deepEqual(
    home.sections.flatMap((section) => section.rows).filter((entry) => entry.kind === "page")
      .length,
    2,
  );
  for (const section of home.sections)
    for (const entry of section.rows)
      assert.equal(entry.id, entry.kind === "project" ? entry.project.id : entry.row.id);
});

test("a tie keeps Projects ahead of Pages, and each kind's own order", () => {
  const tied = [
    { project_id: prj(1), title: "Tide tables", role: "owner", updated_at: at(20) },
    { project_id: prj(3), title: "Glaze tests", role: "owner", updated_at: at(20) },
  ];
  const home = homeEntries(rows([2]), tied, options);
  assert.deepEqual(outline(home), [["Today", ["prj:Tide tables", "prj:Glaze tests", "Fixture 2"]]]);
});

test("the title sort is one section, A to Z, Projects among the Pages", () => {
  const home = homeEntries(rows([10], [2], [5, 2]), projects, { ...options, sort: "title" });
  assert.deepEqual(outline(home), [
    [null, ["Fixture 2", "Fixture 10", "prj:Kiln log", "prj:Tide tables", "prj:Untitled"]],
  ]);
});

test("a copy only this browser holds leads the dated order under its own heading", () => {
  const listed = rows([1], [300, null, { local: true }]);
  // pageRow marks a local copy from the catalog, not from the record.
  listed[1] = { ...listed[1], local: true };
  const home = homeEntries(listed, [], options);
  assert.deepEqual(
    home.sections.map((section) => [section.key, section.rows.map((entry) => entry.row.title)]),
    [
      ["device", ["Fixture 300"]],
      ["today", ["Fixture 1"]],
    ],
  );
});

test("a Project's line counts its Pages and those active today", () => {
  const counted = projects.map((project) =>
    project.role === "owner" ? { ...project, page_count: 64 } : project,
  );
  const lines = (list, extra) =>
    Object.fromEntries(
      homeEntries(rows([1, 1], [2, 1], [200, 1], [3, 2]), list, { ...options, ...extra })
        .sections.flatMap((section) => section.rows)
        .filter((entry) => entry.kind === "project")
        .map((entry) => [entry.project.title, projectLine(entry)]),
    );
  assert.deepEqual(lines(counted), {
    "Tide tables": "64 Pages · 2 updated today",
    // Another person's Project: the listing does not count it.
    "Kiln log": "1 updated today",
    Untitled: "64 Pages",
  });
  // A server that gives no counts: nothing is claimed until the listing ends.
  assert.deepEqual(lines(projects), {
    "Tide tables": "2 updated today",
    "Kiln log": "1 updated today",
    Untitled: null,
  });
  assert.deepEqual(lines(projects, { complete: true }), {
    "Tide tables": "3 Pages · 2 updated today",
    "Kiln log": "1 updated today",
    Untitled: "0 Pages",
  });
});

test("a Project says how many Pages were active today only when the loaded rows hold them all", () => {
  const today = (listed, extra) =>
    Object.fromEntries(
      homeEntries(listed, projects, { ...options, ...extra })
        .sections.flatMap((section) => section.rows)
        .filter((entry) => entry.kind === "project")
        .map((entry) => [entry.project.title, entry.today]),
    );
  const none = { "Tide tables": 0, "Kiln log": 0, Untitled: 0 };
  // Every loaded row is from today and more could load: the 51st may be too.
  const fresh = rows([1, 1], [2, 1], [3, 2]);
  assert.deepEqual(today(fresh), none);
  assert.deepEqual(today(fresh, { complete: true }), { ...none, "Tide tables": 2, "Kiln log": 1 });
  // A listed row older than today: Last activity has passed today's Pages.
  const past = rows([1, 1], [2, 1], [3, 2], [200]);
  assert.deepEqual(today(past), { ...none, "Tide tables": 2, "Kiln log": 1 });
  // A copy on this device is not in the listing's order, so it proves nothing.
  const device = [...fresh, { ...rows([200])[0], local: "pending" }];
  assert.deepEqual(today(device), none);
  // By title the loaded rows are the first of the alphabet, not the newest.
  assert.deepEqual(today(past, { sort: "title" }), none);
  assert.deepEqual(today(past, { sort: "title", complete: true }), {
    ...none,
    "Tide tables": 2,
    "Kiln log": 1,
  });
  const line = homeEntries(past, projects, { ...options, sort: "title" })
    .sections.flatMap((section) => section.rows)
    .find((entry) => entry.kind === "project" && entry.project.title === "Tide tables");
  assert.equal(projectLine(line), null, "nothing is said rather than a wrong number");
});

test("New makes a Page where the listing is, and offers none while the place is unknown", () => {
  const listed = [
    { project_id: prj(1), title: "Tide tables", role: "owner" },
    { project_id: prj(2), title: "Kiln log", role: "editor" },
    { project_id: prj(3), title: "Choir parts", role: "commenter" },
    { project_id: prj(4), title: "Parish records", role: "viewer" },
  ];
  assert.deepEqual(newPagePlace(null, listed), { kind: "loose" });
  assert.deepEqual(newPagePlace(undefined, null), { kind: "loose" });
  for (const index of [0, 1])
    assert.deepEqual(newPagePlace(listed[index].project_id, listed), {
      kind: "project",
      project: listed[index],
    });
  for (const index of [2, 3])
    assert.deepEqual(newPagePlace(listed[index].project_id, listed), { kind: "outside" });
  // list_projects is out, failed, or its first page left the Project out.
  for (const known of [null, undefined, [], listed.slice(0, 2)])
    assert.deepEqual(newPagePlace(prj(4), known), { kind: "unknown" });
});

test("a Project's listing is its sections as Page entries, without held rows", () => {
  const listed = rows([1, 1], [200, 1], [3, 1, { shared: true, held: true }]);
  const sections = pageSections(groupRows(listed, "date", options));
  assert.deepEqual(
    sections.map((section) => [section.label, section.rows.map((entry) => entry.row.title)]),
    [
      ["Today", ["Fixture 1"]],
      ["Yesterday", ["Fixture 200"]],
    ],
  );
  assert.ok(sections.every((section) => section.rows.every((entry) => entry.kind === "page")));
  assert.deepEqual(pageSections([]), []);
});

test("the line beside Home's name counts Projects and loose Pages", () => {
  const note = (list, projectList, extra) =>
    homeNote(homeEntries(list, projectList, { ...options, ...extra }));
  assert.equal(
    note(rows([1], [2], [3, 1]), projects, { looseTotal: 12 }),
    "3 Projects · 12 Loose Pages",
  );
  assert.equal(note(rows([1]), [projects[0]], { looseTotal: 1 }), "1 Project · 1 Loose Page");
  // No answer carried a count and more rows could load: a floor.
  assert.equal(note(rows([1], [2]), []), "2+ Loose Pages");
  assert.equal(note(rows([1], [2]), [], { complete: true }), "2 Loose Pages");
  // A Page made on this device is loose before the listing counts it.
  assert.equal(note(rows([1], [2]), [], { looseTotal: 1 }), "2 Loose Pages");
  assert.equal(note(rows([3, 1]), projects, { looseTotal: 0 }), "3 Projects");
  assert.equal(note([], null), null);
});

test("a Project's count, activity and cover come from its loaded rows", () => {
  const covers = projectCovers(rows([1, 2], [2, 1], [3, 2], [4, 2], [5]), projects, true);
  assert.deepEqual(
    covers.map(({ id: project, title, count, exact, shared, activityAt, previews }) => ({
      project,
      title,
      count,
      exact,
      shared,
      activityAt,
      previews: ids(previews),
    })),
    [
      // Last active first: its newest Page, 10 minutes ago.
      {
        project: prj(2),
        title: "Kiln log",
        // Another person's Project: the listing does not count it.
        count: 0,
        exact: false,
        shared: true,
        activityAt: at(10),
        previews: [id(1), id(3)],
      },
      {
        project: prj(1),
        title: "Tide tables",
        count: 1,
        exact: true,
        shared: false,
        activityAt: at(20),
        previews: [id(2)],
      },
      // No Page of it loaded: the Project record's own time places it.
      {
        project: prj(3),
        title: "Untitled",
        count: 0,
        exact: true,
        shared: false,
        activityAt: at(30),
        previews: [],
      },
    ],
  );
  for (const project of covers) {
    assert.equal(project.accent, groupAccent({ key: `project:${project.id}` }).accent);
    assert.equal(project.href, `/?project=${project.id}`, "a cover leads to the listing");
  }
});

test("an unfinished listing takes a Project's count from its record, and guesses none", () => {
  const counted = projects.map((project) =>
    project.role === "owner" ? { ...project, page_count: 7 } : project,
  );
  const labels = (list, complete = false) =>
    Object.fromEntries(
      projectCovers(rows([1, 2], [2, 1]), list, complete).map((project) => [
        project.id,
        pageCountLabel(project),
      ]),
    );
  assert.deepEqual(labels(counted), { [prj(1)]: "7 Pages", [prj(2)]: null, [prj(3)]: "7 Pages" });
  // A server that gives no counts: nothing is claimed from the loaded rows.
  assert.deepEqual(labels(projects), { [prj(1)]: null, [prj(2)]: null, [prj(3)]: null });
  // A count below the rows already loaded is out of date, and a negative one
  // is malformed: neither shows. A finished listing decides.
  for (const page_count of [0, -5])
    assert.deepEqual(labels([{ ...projects[0], page_count }]), { [prj(1)]: null });
  assert.deepEqual(labels([counted[0]], true), { [prj(1)]: "1 Page" });
});

test("a Project record changed after its newest Page takes the record's time", () => {
  const [cover] = projectCovers(rows([6, 3]), [projects[2]]);
  assert.equal(cover.activityAt, at(30));
});

test("Loose Pages are the account's own Pages in no Project", () => {
  const listed = rows([1], [2, 1], [3, null, { shared: true }], [4]);
  assert.deepEqual(listed.map(isLoose), [true, false, false, true]);
});

test("a count is a floor until the listing ends, and says nothing when nothing loaded", () => {
  assert.equal(pageCountLabel({ count: 12, exact: true }), "12 Pages");
  assert.equal(pageCountLabel({ count: 1, exact: true }), "1 Page");
  assert.equal(pageCountLabel({ count: 0, exact: true }), "0 Pages");
  assert.equal(pageCountLabel({ count: 12, exact: false }), "12+ Pages");
  assert.equal(pageCountLabel({ count: 1, exact: false }), "1+ Pages");
  assert.equal(pageCountLabel({ count: 0, exact: false }), null);
});

test("the grid's card rows: a cover's previews and each loose Page, once, in reading order", () => {
  const home = homeEntries(rows([1], [2, 1], [3, 1], [4, 1], [5]), projects, options);
  // Tide tables leads (its newest Page, 20 minutes ago, follows Fixture 1).
  assert.deepEqual(ids(homeCardRows(home.sections)), [1, 2, 3, 5].map(id));
});

test("no rows and no Projects leave Home empty", () => {
  assert.deepEqual(homeEntries([], null, options), {
    sections: [],
    projects: 0,
    loose: { count: 0, exact: false },
  });
});
