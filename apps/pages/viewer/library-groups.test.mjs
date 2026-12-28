// The library's group sections over loaded rows.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEVICE_GROUP,
  HELD_GROUP,
  ITEMS_GROUP,
  OTHER_OWNERS_GROUP,
  PERSON_FOLD,
  SHARED_GROUP,
  SOMEONE,
  PROJECT_ACCENTS,
  UNDATED_GROUP,
  dateGroup,
  groupAccent,
  groupRows,
  firstName,
  ownerSections,
  peopleCount,
  personAccent,
  personCount,
  personFold,
  projectGroup,
  sharedNote,
} from "./library-groups.ts";
import { pageRow, projectTitles } from "./listing.ts";

const id = (n) => `1a160b47-6df1-4983-81eb-${String(n).padStart(12, "0")}`;
const launch = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
const notes = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
const titles = projectTitles([
  { project_id: launch, title: "Launch" },
  { project_id: notes, title: "Notes" },
]);
const utc = { locale: "en-US", timeZone: "UTC" };
// Tuesday, 3 November 2026, 15:00 UTC.
const now = Date.parse("2026-11-03T15:00:00.000Z");
const at = (iso) => dateGroup(iso, now, utc);

test("date groups follow calendar days, then months of the last year, then years", () => {
  assert.deepEqual(at("2026-11-03T00:00:00.000Z"), { key: "today", label: "Today" });
  assert.deepEqual(at("2026-11-03T23:59:00.000Z"), { key: "today", label: "Today" });
  assert.equal(at("2026-11-04T09:00:00.000Z").label, "Today", "clock skew counts as today");
  assert.deepEqual(at("2026-11-02T23:59:59.000Z"), { key: "yesterday", label: "Yesterday" });
  assert.equal(at("2026-11-02T00:00:00.000Z").label, "Yesterday");
  assert.equal(at("2026-11-01T12:00:00.000Z").label, "Previous 7 days");
  assert.equal(at("2026-10-27T00:00:00.000Z").label, "Previous 7 days");
  assert.equal(at("2026-10-26T23:00:00.000Z").label, "Previous 30 days");
  assert.equal(at("2026-10-04T00:00:00.000Z").label, "Previous 30 days");
  assert.deepEqual(at("2026-10-03T12:00:00.000Z"), { key: "m:2026-10", label: "October 2026" });
  assert.deepEqual(at("2026-09-30T12:00:00.000Z"), {
    key: "m:2026-09",
    label: "September 2026",
  });
  assert.deepEqual(at("2025-12-01T00:00:00.000Z"), {
    key: "m:2025-12",
    label: "December 2025",
  });
  assert.deepEqual(at("2025-11-30T00:00:00.000Z"), { key: "y:2025", label: "2025" });
  assert.deepEqual(at("2019-02-01T00:00:00.000Z"), { key: "y:2019", label: "2019" });
  for (const value of [null, undefined, "", "not a time"]) assert.equal(at(value), UNDATED_GROUP);
});

test("date groups use the browser's time zone for the day boundary", () => {
  // 01:30 UTC on 3 November is still 2 November in New York.
  const late = Date.parse("2026-11-03T01:30:00.000Z");
  const value = "2026-11-02T20:00:00.000Z";
  assert.equal(dateGroup(value, late, utc).label, "Yesterday");
  assert.equal(
    dateGroup(value, late, { locale: "en-US", timeZone: "America/New_York" }).label,
    "Today",
  );
  assert.equal(
    dateGroup("2026-10-01T02:00:00.000Z", now, {
      locale: "en-US",
      timeZone: "America/Los_Angeles",
    }).label,
    "September 2026",
    "a month is named in the browser's time zone",
  );
});

test("Project groups: each Project, Your items, Shared with you, and this device", () => {
  const owned = pageRow({ page_id: id(1), project_id: launch }, titles);
  assert.deepEqual(projectGroup(owned), {
    key: `project:${launch}`,
    label: "Launch",
    projectId: launch,
    href: `/?project=${launch}`,
  });
  assert.equal(projectGroup(pageRow({ page_id: id(2) }, titles)), ITEMS_GROUP);
  assert.equal(
    projectGroup(pageRow({ page_id: id(3), shared: true, project_id: launch }, titles)),
    SHARED_GROUP,
    "a shared row never reveals its Project",
  );
  assert.equal(
    projectGroup(pageRow({ page_id: id(4), pending: true }, titles, { local: true })),
    DEVICE_GROUP,
  );
});

test("groups keep the order their first row appears in, and count loaded rows", () => {
  const rows = [
    pageRow({ page_id: id(9), title: "Draft", pending: true }, titles, { local: true }),
    pageRow({ page_id: id(1), project_id: launch, updated_at: "2026-11-03T10:00:00Z" }, titles),
    pageRow({ page_id: id(2), shared: true, updated_at: "2026-11-02T10:00:00Z" }, titles),
    pageRow({ page_id: id(3), updated_at: "2026-11-01T10:00:00Z" }, titles),
    pageRow({ page_id: id(4), project_id: notes, updated_at: "2026-09-01T10:00:00Z" }, titles),
    pageRow({ page_id: id(5), project_id: launch, updated_at: "2025-01-01T10:00:00Z" }, titles),
    pageRow({ page_id: id(6), shared: true }, titles),
  ];
  const summary = (sections) =>
    sections.map((section) => [section.label, section.rows.map((row) => row.id)]);
  assert.deepEqual(summary(groupRows(rows, "project", { now, ...utc })), [
    ["On this device", [id(9)]],
    ["Launch", [id(1), id(5)]],
    ["Shared with you", [id(2), id(6)]],
    ["Loose Pages", [id(3)]],
    ["Notes", [id(4)]],
  ]);
  assert.deepEqual(summary(groupRows(rows, "date", { now, ...utc })), [
    ["On this device", [id(9)]],
    ["Today", [id(1)]],
    ["Yesterday", [id(2)]],
    ["Previous 7 days", [id(3)]],
    ["September 2026", [id(4)]],
    ["2025", [id(5)]],
    ["No date", [id(6)]],
  ]);
  assert.deepEqual(summary(groupRows(rows, null)), [[null, rows.map((row) => row.id)]]);
  assert.deepEqual(groupRows([], "project"), []);
  assert.deepEqual(groupRows([], null), []);
});

const rin = { key: "k-rin", name: "Rin Okafor", picture: "https://avatars.example/rin.png" };
const sol = { key: "k-sol", name: "Sol Marek" };
const theirs = (n, owner, updated_at, extra = {}) =>
  pageRow({ page_id: id(n), title: `Page ${n}`, shared: true, owner, updated_at, ...extra });
const owners = (sections) =>
  sections.map((section) => [section.key, section.label, section.rows.map((row) => row.id)]);

test("shared rows group by owner, most recently changed owner first, in the listing's order", () => {
  // The listing's own order: newest first.
  const rows = [
    theirs(1, sol, "2026-11-03T10:00:00Z"),
    theirs(2, rin, "2026-11-02T10:00:00Z"),
    theirs(3, sol, "2026-11-01T10:00:00Z"),
    theirs(4, rin, "2026-10-01T10:00:00Z"),
  ];
  const sections = ownerSections(rows);
  assert.deepEqual(owners(sections), [
    ["owner:k-sol", "Sol Marek", [id(1), id(3)]],
    ["owner:k-rin", "Rin Okafor", [id(2), id(4)]],
  ]);
  assert.deepEqual(sections[0].owner, { name: "Sol Marek", picture: null });
  assert.deepEqual(sections[1].owner, { name: "Rin Okafor", picture: rin.picture });
  assert.deepEqual(ownerSections([]), []);
});

test("a title sort keeps the owner groups in activity order and sorts within each", () => {
  // The listing's order under the title sort.
  const rows = [
    theirs(1, rin, "2026-09-01T10:00:00Z", { title: "Alpha" }),
    theirs(2, sol, "2026-10-01T10:00:00Z", { title: "Beta" }),
    theirs(3, rin, "2026-11-03T10:00:00Z", { title: "Gamma" }),
    theirs(4, sol, "2026-08-01T10:00:00Z", { title: "Zeta" }),
  ];
  assert.deepEqual(owners(ownerSections(rows)), [
    ["owner:k-rin", "Rin Okafor", [id(1), id(3)]],
    ["owner:k-sol", "Sol Marek", [id(2), id(4)]],
  ]);
  // A content time counts as the change, as the Last activity sort does.
  const edited = [
    theirs(5, rin, "2026-11-01T10:00:00Z"),
    theirs(6, sol, "2026-01-01T10:00:00Z", { content_updated_at: "2026-11-02T10:00:00Z" }),
  ];
  assert.deepEqual(
    ownerSections(edited).map((section) => section.label),
    ["Sol Marek", "Rin Okafor"],
  );
});

test("rows with no owner follow under Someone, held slots lead, and two owners with one name stay apart", () => {
  const twin = { key: "k-twin", name: "Rin Okafor" };
  const rows = [
    pageRow({ page_id: id(9), shared: true, held: true }),
    theirs(1, undefined, "2026-11-03T12:00:00Z"),
    theirs(2, rin, "2026-11-03T10:00:00Z"),
    theirs(3, twin, "2026-11-02T10:00:00Z"),
    theirs(4, undefined, undefined),
    theirs(5, rin, undefined),
  ];
  const sections = ownerSections(rows);
  assert.deepEqual(owners(sections), [
    [HELD_GROUP.key, null, [id(9)]],
    ["owner:k-rin", "Rin Okafor", [id(2), id(5)]],
    ["owner:k-twin", "Rin Okafor", [id(3)]],
    [OTHER_OWNERS_GROUP.key, SOMEONE, [id(1), id(4)]],
  ]);
  // The unnamed have no name or picture to show, and nothing else of theirs.
  assert.deepEqual(sections.at(-1).owner, { name: null, picture: null });
  assert.equal(sections.at(-1).newest, Date.parse("2026-11-03T12:00:00Z"));
  assert.equal(personAccent(sections.at(-1)), null, "the unnamed get the neutral avatar");
  assert.match(personAccent(sections[1]), /^[1-6]$/);
  assert.doesNotMatch(JSON.stringify(sections.at(-1)), /@|principal|email/);
  // Held slots are no one's; the unnamed count as one group of people.
  assert.equal(sections[0].owner, undefined);
  assert.equal(peopleCount(sections), 3);
  assert.equal(groupAccent(sections[1]).accent, "owner");
  assert.equal(groupAccent(sections.at(-1)).accent, "owner");
});

test("an owner group shows the name and picture of its most recently changed row", () => {
  const renamed = { key: "k-rin", name: "Rin O.", picture: "https://avatars.example/new.png" };
  const [section] = ownerSections([
    theirs(1, rin, "2026-10-01T10:00:00Z", { title: "Alpha" }),
    theirs(2, renamed, "2026-11-03T10:00:00Z", { title: "Beta" }),
  ]);
  assert.equal(section.label, "Rin O.");
  assert.deepEqual(section.owner, { name: "Rin O.", picture: renamed.picture });
  assert.equal(section.rows.length, 2);
});

test("a person's section carries the time of its newest change, or null with none", () => {
  const [first, second] = ownerSections([
    theirs(1, sol, "2026-10-01T10:00:00Z"),
    theirs(2, sol, "2026-01-01T10:00:00Z", { content_updated_at: "2026-11-02T10:00:00Z" }),
    theirs(3, rin, undefined),
  ]);
  assert.equal(first.newest, Date.parse("2026-11-02T10:00:00Z"));
  assert.equal(second.newest, null);
});

test("a person's table folds after two rows of cards, or three rows on a phone", () => {
  assert.deepEqual(PERSON_FOLD, { wide: 8, medium: 6, phone: 3 });
  const dana = { name: "Dana Okafor" };
  for (const [layout, limit] of Object.entries(PERSON_FOLD)) {
    for (const total of [0, 1, limit])
      assert.deepEqual(
        personFold(total, layout, dana),
        { shown: total, more: null },
        `${layout} shows ${total} whole`,
      );
    assert.equal(personFold(limit + 1, layout, dana).shown, limit);
    assert.deepEqual(personFold(40, layout, { ...dana, expanded: true }), {
      shown: 40,
      more: null,
    });
  }
  assert.equal(personFold(17, "wide", dana).more, "Show all 17 from Dana");
  assert.equal(personFold(7, "medium", dana).more, "Show all 7 from Dana");
  assert.equal(personFold(5, "phone", dana).more, "Show 2 more from Dana");
  assert.equal(personFold(4, "phone", dana).more, "Show 1 more from Dana");
  assert.equal(personFold(9, "wide", { name: null }).more, "Show all 9 from Someone");
  assert.equal(personFold(9, "wide").more, "Show all 9 from Someone");
  // With more rows to load the total is a floor, so nothing says "all".
  const partial = { ...dana, complete: false };
  assert.equal(personFold(17, "wide", partial).more, "Show 9 more from Dana");
  assert.equal(personFold(7, "medium", partial).more, "Show 1 more from Dana");
  assert.equal(personFold(5, "phone", partial).more, "Show 2 more from Dana");
  assert.deepEqual(personFold(8, "wide", partial), { shown: 8, more: null });
});

test("a person's count says what was shared, a floor while loading, and only matches under a search", () => {
  const said = (count, options) => Object.values(personCount(count, options)).join("");
  assert.equal(said(3), "shared 3 Pages with you");
  assert.equal(said(1), "shared 1 Page with you");
  assert.equal(said(3, { floor: true }), "shared at least 3 Pages with you");
  assert.equal(said(3, { matches: true }), "3 matches");
  assert.equal(said(1, { matches: true }), "1 match");
  assert.equal(said(2, { matches: true, floor: true }), "at least 2 matches");
  // The floor is in the count, which a phone keeps, never in the words it drops.
  assert.deepEqual(personCount(3, { floor: true }), {
    lead: "shared ",
    count: "at least 3 Pages",
    tail: " with you",
  });
});

test("a person's first name is their first word, and Someone without one", () => {
  assert.equal(firstName("Dana Okafor"), "Dana");
  assert.equal(firstName("  Priya  Raman "), "Priya");
  assert.equal(firstName("Sam"), "Sam");
  for (const none of [null, undefined, "", "   "]) assert.equal(firstName(none), SOMEONE);
});

test("Shared with you's head counts Pages and people", () => {
  assert.equal(sharedNote(9, 3), "9 Pages · 3 people");
  assert.equal(sharedNote(1, 1), "1 Page · 1 person");
  assert.equal(peopleCount(ownerSections([theirs(1, sol, "2026-10-01T10:00:00Z")])), 1);
  assert.equal(peopleCount([]), 0);
});

test("rows a Load more appends join the groups they belong to", () => {
  const first = [
    pageRow({ page_id: id(1), project_id: launch }, titles),
    pageRow({ page_id: id(2) }, titles),
  ];
  const more = [...first, pageRow({ page_id: id(3), project_id: launch }, titles)];
  const sections = groupRows(more, "project");
  assert.deepEqual(
    sections.map((section) => [section.key, section.rows.length]),
    [
      [`project:${launch}`, 2],
      ["items", 1],
    ],
  );
});

test("a Project's accent follows its ID, never its title, and spreads over every accent", () => {
  const first = groupAccent(projectGroup(pageRow({ page_id: id(1), project_id: launch }, titles)));
  assert.match(first.accent, /^[1-6]$/);
  assert.equal(first.recency, null);
  const renamed = projectTitles([{ project_id: launch, title: "Renamed" }]);
  assert.deepEqual(
    groupAccent(projectGroup(pageRow({ page_id: id(2), project_id: launch }, renamed))),
    first,
    "a rename keeps the color",
  );
  // Pinned values: a change here recolors every Project people know.
  assert.equal(groupAccent({ key: `project:${launch}` }).accent, "5");
  assert.equal(groupAccent({ key: `project:${notes}` }).accent, "4");
  const seen = new Set();
  for (let index = 0; index < 64; index++)
    seen.add(
      groupAccent({
        key: `project:prj_${String(index).padStart(8, "0")}-6df1-4983-81eb-489ca5a26812`,
      }).accent,
    );
  assert.equal(seen.size, PROJECT_ACCENTS, "64 Projects use all six accents");
});

test("the fixed groups keep their own accents, and date groups fade with age", () => {
  assert.deepEqual(groupAccent(SHARED_GROUP), { accent: "shared", recency: null });
  assert.deepEqual(groupAccent(DEVICE_GROUP), { accent: "device", recency: null });
  assert.deepEqual(groupAccent(ITEMS_GROUP), { accent: "items", recency: null });
  assert.deepEqual(
    ["today", "yesterday", "week", "month", "m:2026-09", "y:2025", UNDATED_GROUP.key].map((key) =>
      groupAccent({ key }),
    ),
    [0, 1, 2, 3, 4, 5, 5].map((recency) => ({ accent: "date", recency })),
  );
});

test("every group accent reads as text at 4.5:1 on the page and its heading tint, in both themes", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("./style.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf("/* Group accents"));
  const tokens = (selector) => {
    const start = block.indexOf(`${selector} {`);
    assert.ok(start >= 0, `${selector} sets the group accents`);
    const body = block.slice(start, block.indexOf("}", start));
    return Object.fromEntries(
      [...body.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-f]{6});/g)].map(([, name, hex]) => [name, hex]),
    );
  };
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance = (color) => {
    const [r, g, b] = color.map(channel);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
  };
  // A 10% sRGB mix tints more than the heading's 6% in oklab does.
  const tint = (accent, surface) =>
    accent.map((value, index) => value * 0.1 + surface[index] * 0.9);
  // --background: oklch(1 0 0) and oklch(0.145 0 0) (src/styles/notebook-tokens.css).
  for (const [selector, surface] of [
    [":root", [255, 255, 255]],
    [":root.dark", [10, 10, 10]],
  ]) {
    const set = tokens(selector);
    const names = [1, 2, 3, 4, 5, 6]
      .map((n) => `--chart-${n}`)
      .concat(["--group-shared", "--group-device"]);
    assert.deepEqual(Object.keys(set).sort(), names.sort(), `${selector} sets every accent`);
    assert.equal(new Set(Object.values(set)).size, names.length, `${selector} accents differ`);
    for (const [name, hex] of Object.entries(set)) {
      const accent = rgb(hex);
      for (const background of [surface, tint(accent, surface)])
        assert.ok(
          ratio(accent, background) >= 4.5,
          `${selector} ${name} ${hex}: ${ratio(accent, background).toFixed(2)}:1`,
        );
    }
  }
});
