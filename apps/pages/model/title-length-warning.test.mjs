import test from "node:test";
import assert from "node:assert/strict";
import { SUGGESTED_PAGE_TITLE } from "../shared/page-title.ts";
import { titleLengthWarning } from "./title-length-warning.ts";

const suggested = (title) => titleLengthWarning(title)?.suggested_title;

test("only a title past the suggested length is answered, counted in characters", () => {
  assert.equal(titleLengthWarning("a".repeat(SUGGESTED_PAGE_TITLE)), null);
  assert.equal(titleLengthWarning("🧭".repeat(SUGGESTED_PAGE_TITLE)), null);
  assert.equal(titleLengthWarning(` ${"a".repeat(SUGGESTED_PAGE_TITLE)} `), null);
  assert.equal(titleLengthWarning("Garden Club Meeting Notes — March 14"), null);
  for (const title of ["", undefined, null]) assert.equal(titleLengthWarning(title), null);
  const warning = titleLengthWarning("a".repeat(SUGGESTED_PAGE_TITLE + 1));
  assert.equal(warning.code, "title_too_long");
  assert.equal(warning.length, SUGGESTED_PAGE_TITLE + 1);
  assert.equal(warning.suggested_length, SUGGESTED_PAGE_TITLE);
  assert.equal(Object.hasOwn(warning, "suggested_title"), false);
});

test("the suggestion is the longest part before a subtitle that fits", () => {
  for (const [title, name] of [
    [
      "Seed Orders, Bed Assignments, and Watering Rota — Planning & Open Questions",
      "Seed Orders, Bed Assignments, and Watering Rota",
    ],
    [
      "Greenhouse heating options: comparing running costs over one full winter",
      "Greenhouse heating options",
    ],
    [
      "Spring handoff: greenhouse keys and watering rota — notes for March",
      "Spring handoff: greenhouse keys and watering rota",
    ],
    [
      "Compost Bins and Leaf Mould - Where They Go and Who Turns Them",
      "Compost Bins and Leaf Mould",
    ],
  ])
    assert.equal(suggested(title), name);
});

test("a title with no part that names the Page gets no suggestion", () => {
  for (const title of [
    "Design: our own raised-bed layout for the north plot (replacing rows)",
    "Mar 1 Checkup: Irrigation Timer Audit & Greenhouse Sensor Status (v2)",
    "Building paths for wheelbarrows that don't turn every bed into mud",
    "Raised beds, cold frames, and volunteer-maintained flower borders",
    `${"Long words before ".repeat(5)}— the break`,
  ]) {
    assert.equal(titleLengthWarning(title).code, "title_too_long");
    assert.equal(suggested(title), undefined, title);
  }
});
