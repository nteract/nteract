import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { pageOutline } from "./page-outline.ts";
import { pageTextMatches } from "./page-text-search.ts";
import { richFromSource } from "./richtext-test-support.mjs";

function makeDoc(blocks) {
  let doc = A.init();
  doc = A.change(doc, (draft) => {
    draft.blocks = {};
    blocks.forEach((block, index) => {
      draft.blocks[block.id] = { position: `a${index}`, markdown: block.markdown };
    });
    for (const block of blocks) richFromSource(draft, block.id);
  });
  return doc;
}
const marked = (match) =>
  match.snippet.marks.map(([start, end]) => match.snippet.text.slice(start, end));

const doc = makeDoc([
  { id: "b1", markdown: "Opening words before any heading.\n\n## Plan\n\nShip the Beta in March." },
  { id: "b2", markdown: "The beta needs a rollback.\n\n### Risks\n\nNothing about it here." },
  { id: "b3", markdown: "## Beta notes\n\nLast words." },
]);

test("each text block that holds the query is a match under its heading", () => {
  const matches = pageTextMatches(doc, "beta");
  assert.deepEqual(
    matches.map((match) => [match.heading?.text ?? null, match.snippet.text]),
    [
      ["Plan", "Ship the Beta in March."],
      // A heading carries into the next block.
      ["Plan", "The beta needs a rollback."],
      // A heading that matches names itself.
      ["Beta notes", "Beta notes"],
    ],
  );
  assert.deepEqual(matches.map(marked), [["Beta"], ["beta"], ["Beta"]]);
  const anchors = new Map(pageOutline(doc).map((item) => [item.text, item.anchor]));
  assert.equal(matches[0].heading.anchor, anchors.get("Plan"));
  assert.equal(matches[2].heading.anchor, anchors.get("Beta notes"));
  assert.equal(new Set(matches.map((match) => match.id)).size, matches.length);
});

test("text before the first heading has no heading", () => {
  const [match] = pageTextMatches(doc, "opening");
  assert.equal(match.heading, null);
  assert.deepEqual(marked(match), ["Opening"]);
});

test("a short or empty query, or no document, matches nothing", () => {
  assert.deepEqual(pageTextMatches(doc, " b "), []);
  assert.deepEqual(pageTextMatches(doc, ""), []);
  assert.deepEqual(pageTextMatches(null, "beta"), []);
  assert.deepEqual(pageTextMatches(doc, "absent"), []);
});

test("the limit caps the matches in document order", () => {
  assert.deepEqual(
    pageTextMatches(doc, "beta", 2).map((match) => match.snippet.text),
    ["Ship the Beta in March.", "The beta needs a rollback."],
  );
});

test("a long block is cut to a snippet around the first match, with every match in it marked", () => {
  const long = makeDoc([
    {
      id: "b1",
      markdown: `${"Lead words ".repeat(12)}the needle sits here and a second needle follows. ${"Tail words ".repeat(20)}`,
    },
  ]);
  const [match] = pageTextMatches(long, "Needle");
  assert.match(match.snippet.text, /^…/);
  assert.match(match.snippet.text, /…$/);
  assert.ok(match.snippet.text.length < 130, match.snippet.text);
  assert.deepEqual(marked(match), ["needle", "needle"]);
  // The snippet starts at a word.
  assert.match(match.snippet.text, /^…(Lead|words) /);
});

test("list items, table cells and code lines are separate places", () => {
  const mixed = makeDoc([
    {
      id: "b1",
      markdown: [
        "## Steps",
        "- Pack the kit",
        "- Check the kit twice",
        "| Item | Note |\n| --- | --- |\n| Tent | kit bag |\n| Stove | spare |",
        "```\nload kit\n```",
      ].join("\n\n"),
    },
  ]);
  const matches = pageTextMatches(mixed, "kit");
  assert.deepEqual(
    matches.map((match) => match.snippet.text),
    ["Pack the kit", "Check the kit twice", "kit bag", "load kit"],
  );
  assert.ok(matches.every((match) => match.heading.text === "Steps"));
  assert.equal(new Set(matches.map((match) => match.id)).size, 4);
});

test("two headings in one block each own the text after them", () => {
  const two = makeDoc([
    { id: "b1", markdown: "## First\n\nalpha word\n\n## Second\n\nalpha again" },
  ]);
  const anchors = new Map(pageOutline(two).map((item) => [item.text, item.anchor]));
  assert.deepEqual(
    pageTextMatches(two, "alpha").map((match) => [match.heading.text, match.heading.anchor]),
    [
      ["First", anchors.get("First")],
      ["Second", anchors.get("Second")],
    ],
  );
});

test("an inline image parts the words on each side of it", () => {
  const image = makeDoc([{ id: "b1", markdown: "left![pic](https://example.com/a.png)right" }]);
  assert.deepEqual(pageTextMatches(image, "leftright"), []);
  assert.equal(pageTextMatches(image, "right").length, 1);
});
