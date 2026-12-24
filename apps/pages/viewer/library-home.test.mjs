// Home's sections over the library's loaded rows and the account's Projects.
import test from "node:test";
import assert from "node:assert/strict";
import {
  HOME_ALSO,
  HOME_PROJECTS,
  HOME_RECENT,
  homePreviewRows,
  homeSections,
  isLoose,
  pageCountLabel,
  projectsCaption,
} from "./library-home.ts";
import { groupAccent } from "./library-groups.ts";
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

test("Jump back in takes the first rows, Also changed the next, and held rows take no place", () => {
  const listed = rows(
    [1, 1],
    [2, null, { shared: true, held: true }],
    [3],
    [4, 2],
    [5, 1],
    [6],
    [7, null, { shared: true }],
    ...Array.from({ length: 9 }, (_, index) => [8 + index, 1]),
  );
  const home = homeSections(listed, projects);
  assert.deepEqual(ids(home.recent), [1, 3, 4, 5, 6].map(id));
  assert.equal(home.recent.length, HOME_RECENT);
  assert.deepEqual(ids(home.also), [7, 8, 9, 10, 11, 12, 13].map(id));
  assert.equal(home.also.length, HOME_ALSO);
});

test("a Project's count, activity and cover come from its loaded rows", () => {
  const home = homeSections(rows([1, 2], [2, 1], [3, 2], [4, 2], [5]), projects, {
    complete: true,
  });
  assert.deepEqual(
    home.projects.map(({ id: project, title, count, exact, shared, activityAt, previews }) => ({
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
  assert.equal(home.projectTotal, 3);
  for (const project of home.projects)
    assert.equal(project.accent, groupAccent({ key: `project:${project.id}` }).accent);
});

test("an unfinished listing takes a Project's count from its record, and guesses none", () => {
  const counted = projects.map((project) =>
    project.role === "owner" ? { ...project, page_count: 7 } : project,
  );
  const labels = (list, options) =>
    Object.fromEntries(
      homeSections(rows([1, 2], [2, 1]), list, options).projects.map((project) => [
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
  assert.deepEqual(labels([counted[0]], { complete: true }), { [prj(1)]: "1 Page" });
});

test("a Project record changed after its newest Page takes the record's time", () => {
  const [cover] = homeSections(rows([6, 3]), [projects[2]]).projects;
  assert.equal(cover.activityAt, at(30));
});

test("Home shows at most eight Projects and counts them all", () => {
  const many = Array.from({ length: 11 }, (_, index) => ({
    project_id: prj((index + 5).toString(16)),
    title: `Shelf ${index}`,
    role: "owner",
    updated_at: at(index),
  }));
  const home = homeSections([], many);
  assert.equal(home.projects.length, HOME_PROJECTS);
  assert.equal(home.projectTotal, 11);
  assert.deepEqual(
    home.projects.map((project) => project.title),
    many.slice(0, 8).map((project) => project.title),
  );
  assert.equal(projectsCaption(8, 11), "8 of 11, last active first");
  assert.equal(projectsCaption(3, 3), "Last active first");
});

test("Loose Pages are the account's own Pages in no Project", () => {
  const listed = rows([1], [2, 1], [3, null, { shared: true }], [4], [5], [6], [7]);
  assert.deepEqual(listed.map(isLoose), [true, false, false, true, true, true, true]);
  const home = homeSections(listed, projects);
  assert.deepEqual(ids(home.loose.rows), [1, 4, 5, 6].map(id));
  assert.deepEqual([home.loose.count, home.loose.exact], [5, false]);
  assert.equal(homeSections(rows([2, 1]), projects).loose, null);
});

test("a count is a floor until the listing ends, and says nothing when nothing loaded", () => {
  assert.equal(pageCountLabel({ count: 12, exact: true }), "12 Pages");
  assert.equal(pageCountLabel({ count: 1, exact: true }), "1 Page");
  assert.equal(pageCountLabel({ count: 0, exact: true }), "0 Pages");
  assert.equal(pageCountLabel({ count: 12, exact: false }), "12+ Pages");
  assert.equal(pageCountLabel({ count: 1, exact: false }), "1+ Pages");
  assert.equal(pageCountLabel({ count: 0, exact: false }), null);
});

test("each previewed row is asked for once, in reading order", () => {
  const home = homeSections(rows([1], [2, 1], [3, 1], [4]), projects);
  assert.deepEqual(ids(homePreviewRows(home)), [1, 2, 3, 4].map(id));
});

test("no rows and no Projects leave every section empty", () => {
  assert.deepEqual(homeSections([], null), {
    recent: [],
    projects: [],
    projectTotal: 0,
    projectsKnown: true,
    loose: null,
    also: [],
  });
});

test("an account with no Projects gets Loose Pages as its list, and Also changed keeps the rest", () => {
  const list = rows(
    ...Array.from({ length: 16 }, (_, n) => [n + 1]),
    [17, null, { shared: true }],
    [18, null, { shared: true }],
  );
  const home = homeSections(list, [], { complete: false, looseTotal: 40 });
  assert.equal(home.loose.main, true);
  assert.deepEqual(
    home.loose.rows.map((row) => row.id),
    list.slice(0, 12).map((row) => row.id),
    "the list starts at the newest Page, whatever Jump back in shows",
  );
  assert.deepEqual([home.loose.count, home.loose.exact, home.loose.more], [40, true, true]);
  assert.deepEqual(
    home.also.map((row) => row.id),
    [id(17), id(18)],
    "a Page in the list is not listed again",
  );
  assert.deepEqual(homePreviewRows(home), home.recent, "the list draws no previews");

  const few = homeSections(rows([1], [2]), [], { complete: true, looseTotal: 2 });
  assert.deepEqual([few.loose.rows.length, few.loose.more], [2, false]);
  assert.deepEqual(few.also, []);
});

test("with Projects, Loose Pages is a card of the newest four with the listing's own count", () => {
  const list = rows([1, 1], [2], [3], [4], [5], [6], [7]);
  const home = homeSections(list, projects, { complete: false, looseTotal: 212 });
  assert.equal(home.loose.main, false);
  assert.deepEqual(
    home.loose.rows.map((row) => row.id),
    [id(2), id(3), id(4), id(5)],
  );
  assert.equal(pageCountLabel(home.loose), "212 Pages");
  assert.equal(home.loose.more, true);
  // Every loaded row is in a Project: the count alone says Loose Pages exist.
  const none = homeSections(rows([1, 1]), projects, { looseTotal: 3 });
  assert.deepEqual([none.loose.rows, none.loose.count, none.loose.more], [[], 3, true]);
  // A Page made on this device is loose before the listing counts it.
  const ahead = homeSections(rows([1], [2]), projects, { looseTotal: 1 });
  assert.equal(ahead.loose.count, 2);
});

test("until list_projects answers, Home shows neither Projects nor Loose Pages", () => {
  const home = homeSections(rows([1], [2]), [], { looseTotal: 2, projectsKnown: false });
  assert.equal(home.projectsKnown, false);
  assert.equal(home.loose, null);
  assert.equal(home.recent.length, 2);
});
