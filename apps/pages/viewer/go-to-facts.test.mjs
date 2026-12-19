import assert from "node:assert/strict";
import test from "node:test";
import { goToFacts } from "./go-to-facts.ts";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const facts = goToFacts([{ project_id: "prj_a", title: "Search beta" }, { project_id: "prj_b" }]);

test("a Page's age is read from the time the library sorts by", () => {
  assert.deepEqual(facts({ updated_at: ago(0) }, NOW), {
    at: NOW,
    age: "now",
    where: "Your items",
  });
  // An edit's time wins over a rename's.
  const edited = facts({ updated_at: ago(1), content_updated_at: ago(90) }, NOW);
  assert.equal(edited.at, NOW - 90 * 60_000);
  assert.equal(edited.age, "1h");
  assert.deepEqual(facts({}, NOW), { at: null, age: "", where: "Your items" });
  assert.deepEqual(facts({ updated_at: "not a time" }, NOW), {
    at: null,
    age: "",
    where: "Your items",
  });
});

test("a Page lives in its Project, else with what is shared, else in your items", () => {
  assert.equal(facts({ project_id: "prj_a" }, NOW).where, "Search beta");
  assert.equal(facts({ project_id: "prj_b" }, NOW).where, "Untitled");
  assert.equal(facts({ project_id: "prj_unknown" }, NOW).where, "Project");
  // A Project member's shared row keeps its Project.
  assert.equal(facts({ project_id: "prj_a", shared: true }, NOW).where, "Search beta");
  assert.equal(facts({ shared: true }, NOW).where, "Shared with you");
  assert.equal(goToFacts(null)({ project_id: "prj_a" }, NOW).where, "Project");
});
