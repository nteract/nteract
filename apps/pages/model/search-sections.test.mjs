import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.ts";
import { pageHeadingAnchors } from "./heading-anchors.ts";
import { projectReadContent } from "./read-content.ts";
import {
  SEARCH_MAX_ROWS,
  SEARCH_PATH_HEADING_MAX_BYTES,
  SEARCH_ROW_MAX_BYTES,
  pageSearchSections,
  splitBytes,
} from "./search-sections.ts";

const pageId = "44444444-4444-4444-8444-444444444444";
const asset = `/api/pages/${pageId}/assets/${"a".repeat(64)}`;
const owner = { principal: "owner", displayName: "Owner", driver: "Browser" };

const page = (markdown, title = "Search") =>
  A.change(A.from(createPageData({ pageId, title })), (draft) => initializePage(draft, markdown));
const edit = (doc, operations) =>
  A.change(doc, (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations },
      identity: owner,
    }),
  );
const outline = (doc) => projectReadContent(doc, { include_content: false }).outline;
const bytes = (text) => Buffer.byteLength(text, "utf8");

test("sections run heading to heading and name headings the way read_page does", async (t) => {
  const doc = page(
    [
      "Opening words before any heading.",
      "# Plan",
      "Read [the guide](https://example.com/guide) first.",
      "## Details",
      "- first item\n- second item",
      "| col a | col b |\n|--|--|\n| cell one | cell two |",
      "```python\nprint('kernel')\n```",
      `![Usage chart](${asset})`,
      "# Plan",
      "Again.",
    ].join("\n\n"),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  assert.equal(truncated, false);
  const read = outline(doc);
  const headings = read.filter((entry) => entry.type === "heading");

  assert.deepEqual(
    sections.map(({ ordinal, part, anchor, heading, heading_path }) => ({
      ordinal,
      part,
      anchor,
      heading,
      heading_path,
    })),
    [
      { ordinal: 0, part: 0, anchor: null, heading: null, heading_path: [] },
      { ordinal: 1, part: 0, anchor: "plan", heading: "Plan", heading_path: [] },
      { ordinal: 2, part: 0, anchor: "details", heading: "Details", heading_path: ["Plan"] },
      { ordinal: 3, part: 0, anchor: "plan-1", heading: "Plan", heading_path: [] },
    ],
  );
  // The lead names the first node; each section its heading's node id.
  assert.equal(sections[0].node_id, read[0].node_id);
  assert.deepEqual(
    sections.slice(1).map((row) => [row.anchor, row.node_id]),
    headings.map((entry) => [entry.anchor, entry.node_id]),
  );
  assert.ok(sections.every((row) => typeof row.node_id === "string"));
  assert.deepEqual(
    sections.slice(1).map((row) => row.anchor),
    pageHeadingAnchors(doc).map((entry) => entry.anchor),
  );

  assert.equal(sections[0].text, "Opening words before any heading.");
  // Link text, not its href.
  assert.equal(sections[1].text, "Read the guide first.");
  for (const word of ["first item", "second item", "cell one", "cell two", "print('kernel')"])
    assert.ok(sections[2].text.includes(word), word);
  assert.ok(sections[2].text.includes("Usage chart"));
  assert.ok(!sections[2].text.includes("/api/pages"));
  assert.ok(!sections[2].text.includes("Details"), "the heading is not repeated in text");
  for (const row of sections) assert.match(row.hash, /^[0-9a-f]{64}$/);
});

test("anchors equal pageHeadingAnchors with repeats, nested headings and blank text", async (t) => {
  const doc = page(
    [
      "# Notes",
      "> # Quoted heading\n> inside a quote",
      "# Notes",
      "# ✨",
      "### Notes 1",
      "text",
      "# Café ✨ 東京",
    ].join("\n\n"),
  );
  t.after(() => A.free(doc));
  const { sections } = await pageSearchSections(doc);
  const anchors = pageHeadingAnchors(doc).map((entry) => entry.anchor);
  // The quoted heading is no section, but it still takes its anchor, so the
  // ones after it match the browser's.
  assert.deepEqual(anchors, [
    "notes",
    "quoted-heading",
    "notes-1",
    "section",
    "notes-1-1",
    "café-東京",
  ]);
  assert.deepEqual(
    sections.map((row) => row.anchor),
    ["notes", "notes-1", "section", "notes-1-1", "café-東京"],
  );
  assert.ok(sections[0].text.includes("Quoted heading"));
  assert.deepEqual(sections[3].heading_path, ["✨"]);
});

test("a dataframe adds its title; a Page with no text adds nothing", async (t) => {
  const frame = edit(page("Intro"), [
    {
      op: "insert_node",
      type: "dataframe",
      attrs: { asset_id: "d".repeat(64), title: "Usage by day" },
    },
  ]);
  t.after(() => A.free(frame));
  const { sections } = await pageSearchSections(frame);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].text, "Intro\nUsage by day");

  const empty = page("");
  t.after(() => A.free(empty));
  assert.deepEqual(await pageSearchSections(empty), { sections: [], truncated: false });
});

test("an oversized section continues in rows with the same anchor and node id", async (t) => {
  const words = Array.from({ length: 4000 }, (_, i) => `word${i}`);
  const doc = page(`# Long\n\n${words.join(" ")}\n\n# After\n\nshort`);
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  assert.equal(truncated, false);
  const long = sections.filter((row) => row.anchor === "long");
  assert.ok(long.length > 2, `expected continuation rows, got ${long.length}`);
  assert.deepEqual(
    long.map((row) => row.part),
    long.map((_, index) => index),
  );
  assert.equal(new Set(long.map((row) => row.node_id)).size, 1);
  assert.equal(new Set(long.map((row) => row.hash)).size, long.length);
  for (const row of long) assert.ok(bytes(row.text) <= SEARCH_ROW_MAX_BYTES);
  // Cut between words: every word survives whole.
  assert.deepEqual(
    long.flatMap((row) => row.text.split(/\s+/)),
    words,
  );
  assert.deepEqual(
    sections.map((row) => row.ordinal),
    sections.map((_, index) => index),
  );
  assert.equal(sections.at(-1).anchor, "after");
});

test("budgets stop the projection and say so", async (t) => {
  const many = page(
    Array.from({ length: SEARCH_MAX_ROWS + 10 }, (_, i) => `# H${i}\n\ntext ${i}`).join("\n\n"),
  );
  t.after(() => A.free(many));
  const byRows = await pageSearchSections(many);
  assert.equal(byRows.truncated, true);
  assert.equal(byRows.sections.length, SEARCH_MAX_ROWS);

  const big = page(`# Big\n\n${"lorem ipsum ".repeat(5000)}`);
  t.after(() => A.free(big));
  const byBytes = await pageSearchSections(big, { pageMaxBytes: 10_000, rowMaxBytes: 4096 });
  assert.equal(byBytes.truncated, true);
  const total = byBytes.sections.reduce(
    (sum, row) =>
      sum + bytes(row.text) + bytes(row.heading ?? "") + bytes(JSON.stringify(row.heading_path)),
    0,
  );
  assert.ok(total <= 10_000, `total ${total}`);
  assert.ok(byBytes.sections.every((row) => bytes(row.text) <= 4096));

  // Exhausting pageMaxBytes right at a row boundary or mid-multibyte char
  // must not push an empty trailing continuation row.
  const exact = page("abcdefghij");
  t.after(() => A.free(exact));
  // Lead row heading_path is "[]" (2 bytes); 4 bytes fit in part 0, leaving
  // exactly 2 bytes (enough for "[]" only, zero for text).
  const atBoundary = await pageSearchSections(exact, { pageMaxBytes: 8, rowMaxBytes: 4 });
  assert.equal(atBoundary.truncated, true);
  assert.equal(atBoundary.sections.length, 1);
  assert.equal(atBoundary.sections[0].text, "abcd");

  const multi = page("ab😀cd");
  t.after(() => A.free(multi));
  // 2 bytes for "[]" + 2 bytes for "ab" + 2 bytes remaining (< 4-byte emoji).
  const midEmoji = await pageSearchSections(multi, { pageMaxBytes: 6, rowMaxBytes: 100 });
  assert.equal(midEmoji.truncated, true);
  assert.equal(midEmoji.sections.length, 1);
  assert.equal(midEmoji.sections[0].text, "ab");
});

test("hashes follow content, not position", async (t) => {
  const before = page("# One\n\nfirst\n\n# Two\n\nsecond");
  const [, first] = outline(before);
  const same = A.clone(before);
  const inserted = edit(A.clone(before), [
    { op: "insert_markdown", after_node_id: first.node_id, markdown: "# Middle\n\nnew" },
  ]);
  const changed = edit(A.clone(before), [
    { op: "replace_match", node_id: first.node_id, match_text: "first", replacement: "edited" },
  ]);
  t.after(() => [before, same, inserted, changed].forEach((doc) => A.free(doc)));
  const rows = async (doc) => (await pageSearchSections(doc)).sections;
  const [a, b, c, d] = await Promise.all([before, same, inserted, changed].map(rows));
  assert.deepEqual(b, a);
  assert.deepEqual(
    c.map((row) => [row.ordinal, row.heading]),
    [
      [0, "One"],
      [1, "Middle"],
      [2, "Two"],
    ],
  );
  // "Two" moved from ordinal 1 to 2 and keeps its hash.
  assert.equal(c[2].hash, a[1].hash);
  assert.equal(d[0].text, "edited");
  assert.notEqual(d[0].hash, a[0].hash);
  assert.equal(d[1].hash, a[1].hash);
});

test("splitBytes cuts on a code point and prefers whitespace", () => {
  assert.deepEqual(splitBytes("short", 100), ["short", ""]);
  assert.deepEqual(splitBytes("alpha beta gamma", 12), ["alpha beta", " gamma"]);
  const [head, rest] = splitBytes("東京東京", 7);
  assert.equal(head, "東京");
  assert.equal(rest, "東京");
  assert.deepEqual(splitBytes("🌊🌊", 5), ["🌊", "🌊"]);
});

test("each heading_path entry keeps at most SEARCH_PATH_HEADING_MAX_BYTES", async (t) => {
  const long = `${"word ".repeat(1700)}end`;
  const doc = page(
    [`# ${long}`, ...Array.from({ length: 100 }, (_, i) => `## Sub ${i}\n\nbody ${i}`)].join(
      "\n\n",
    ),
  );
  t.after(() => A.free(doc));
  const { sections } = await pageSearchSections(doc);
  const children = sections.filter((section) => section.heading_path.length);
  assert.equal(children.length, 100);
  for (const section of children) {
    assert.equal(section.heading_path.length, 1);
    assert.ok(bytes(section.heading_path[0]) <= SEARCH_PATH_HEADING_MAX_BYTES);
    assert.ok(long.startsWith(section.heading_path[0]));
  }
  const pathBytes = children.reduce(
    (sum, section) => sum + bytes(JSON.stringify(section.heading_path)),
    0,
  );
  assert.ok(pathBytes < 100 * (SEARCH_PATH_HEADING_MAX_BYTES + 8), `${pathBytes}`);
});

test("search includes the source of inline and display equations", async (t) => {
  const doc = page("Use $x^2$ here.\n\n$$\n\\frac{a}{b}\n$$");
  t.after(() => A.free(doc));
  const { sections } = await pageSearchSections(doc);
  assert.match(sections[0].text, /Use x\^2 here\./);
  assert.ok(sections[0].text.includes("\\frac{a}{b}"));
});
