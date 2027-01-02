import assert from "node:assert/strict";
import { test } from "node:test";
import { unsupportedMarkdown } from "../model/markdown-scan.ts";
import { starterContent, starterParts } from "./starter-content.ts";
import {
  LEGACY_STARTERS,
  configuredStarterMarkdown,
  configuredStarters,
  defaultStarterIds,
  readStarterOffers,
  starterId,
  starterIds,
  starterMarkdownVariables,
  starters,
} from "./starter-pages.ts";
import { STARTER_ASSETS, partsAssets, partsSources, partsViews } from "./starter-parts.ts";

test("starter configuration preserves the chosen order, filters unknown IDs, and accepts an empty list", () => {
  assert.deepEqual(configuredStarters(undefined), [
    "weekly",
    "decision",
    "research",
    "meeting",
    "explainer",
  ]);
  assert.deepEqual(configuredStarters(undefined), defaultStarterIds);
  assert.equal(starters.explainer.label, "Explainer");
  assert.deepEqual(configuredStarters(""), []);
  assert.deepEqual(configuredStarters(" trip,unknown,weekly,trip "), ["trip", "weekly"]);
  assert.deepEqual(configuredStarters("unknown"), []);
});

test("an id this set replaced selects its successor, once", () => {
  assert.deepEqual(LEGACY_STARTERS, { dashboard: "weekly", design: "decision", focus: "meeting" });
  assert.deepEqual(configuredStarters("dashboard,focus"), ["weekly", "meeting"]);
  assert.deepEqual(configuredStarters("focus,design,dashboard"), ["meeting", "decision", "weekly"]);
  assert.deepEqual(configuredStarters("weekly,dashboard,research"), ["weekly", "research"]);
  assert.equal(starterId("dashboard"), "weekly");
  assert.equal(starterId("trip"), "trip");
  for (const value of ["toString", "", "Weekly", 3, null, undefined])
    assert.equal(starterId(value), null);
});

test("a starter's own Markdown variable wins over the one for the id it replaced", () => {
  assert.deepEqual(starterMarkdownVariables("meeting"), [
    "PAGES_STARTER_MEETING_MARKDOWN",
    "PAGES_STARTER_FOCUS_MARKDOWN",
  ]);
  assert.deepEqual(starterMarkdownVariables("trip"), ["PAGES_STARTER_TRIP_MARKDOWN"]);
  const old = { PAGES_STARTER_FOCUS_MARKDOWN: "# Old" };
  assert.equal(configuredStarterMarkdown(old, "meeting"), "# Old");
  assert.equal(
    configuredStarterMarkdown({ ...old, PAGES_STARTER_MEETING_MARKDOWN: "# New" }, "meeting"),
    "# New",
  );
  assert.equal(configuredStarterMarkdown(old, "decision"), undefined);
  assert.equal(configuredStarterMarkdown({ PAGES_STARTER_TRIP_MARKDOWN: 3 }, "trip"), undefined);
});

test("offers keep known starters once and drop anything malformed", () => {
  assert.deepEqual(
    readStarterOffers([
      { id: "trip" },
      { id: "weekly", markdown: "# Mine" },
      { id: "trip", markdown: "again" },
      { id: "dashboard" },
      { id: "meeting", markdown: 4 },
      "weekly",
      null,
    ]),
    [{ id: "trip" }, { id: "weekly", markdown: "# Mine" }, { id: "meeting" }],
  );
  for (const value of [undefined, {}, "weekly"]) assert.deepEqual(readStarterOffers(value), []);
});

for (const id of starterIds) {
  test(`the ${id} starter is a complete Page of supported content`, () => {
    const content = starterContent[id];
    assert.ok(starters[id].label && starters[id].title);
    assert.ok(content.prompt.startsWith("Make a Page"), content.prompt);
    assert.doesNotMatch(content.prompt, /[“”"]/);
    assert.ok(content.reads);
    const parts = starterParts(id);
    assert.ok(parts.some((part) => part.kind === "markdown"));
    for (const part of parts) {
      if (part.kind === "markdown") {
        assert.equal(unsupportedMarkdown(part.markdown), null);
        // The Page's title is shown above the content, so no part repeats it.
        assert.ok(!part.markdown.startsWith(`# ${starters[id].title}`));
      }
      if (part.kind === "image") assert.ok(Object.hasOwn(STARTER_ASSETS, part.asset));
    }
    // Every chart and table a part names is defined, with a stored file.
    const views = partsViews(content, parts);
    const sources = partsSources(content, parts);
    assert.equal(views.length, parts.filter((part) => part.kind === "view").length);
    for (const view of views)
      for (const { source_id } of Object.values(view.data ?? {}))
        assert.ok(
          sources.some((source) => source.source_id === source_id),
          `${view.view_id} reads ${source_id}`,
        );
    for (const asset of partsAssets(content, parts))
      assert.ok(Object.hasOwn(STARTER_ASSETS, asset));
  });
}

test("a deployment's Markdown replaces the text and pictures; charts and tables follow it", () => {
  assert.deepEqual(
    starterParts("weekly", "# Ours").map((part) => part.kind),
    ["markdown", "view", "dataframe"],
  );
  assert.deepEqual(starterParts("trip", "# Ours"), [{ kind: "markdown", markdown: "# Ours" }]);
  assert.deepEqual(partsAssets(starterContent.trip, starterParts("trip", "# Ours")), []);
  assert.deepEqual(partsAssets(starterContent.trip, starterParts("trip")), [
    "coast.webp",
    "route.webp",
  ]);
});
