import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { pageHeadingAnchors } from "./heading-anchors.ts";
import { orderedBlockIds } from "./order.ts";
import { outlineItemForBlock, pageOutline } from "./page-outline.ts";
import { richFromSource } from "./richtext-test-support.mjs";

function makeDoc(blocks, { views = {}, sources = {} } = {}) {
  let doc = A.init();
  doc = A.change(doc, (draft) => {
    draft.blocks = {};
    draft.views = views;
    draft.sources = sources;
    blocks.forEach((block, index) => {
      draft.blocks[block.id] = {
        position: `a${index}`,
        markdown: block.markdown,
      };
    });
    for (const block of blocks) {
      richFromSource(draft, block.id);
    }
  });
  return doc;
}

test("pageOutline projects headings with anchors matching pageHeadingAnchors", () => {
  let doc = makeDoc([
    { id: "b1", markdown: "## Executive Summary\n\nIntro text" },
    { id: "b2", markdown: "## Notes\n\n### Details\n\n## Notes" },
  ]);

  // Add a heading containing an image with whitespace-only alt text to verify
  // slug parity with pageHeadingAnchors.
  doc = A.change(doc, (draft) => {
    draft.blocks.b3 = { position: "a2", richText: "" };
    A.splitBlock(draft.blocks.b3, ["richText"], 0, {
      type: "heading",
      parents: [],
      attrs: { level: 2 },
    });
    A.splice(draft.blocks.b3, ["richText"], 1, 0, "A");
    A.splitBlock(draft.blocks.b3, ["richText"], 2, {
      type: "image",
      parents: ["heading"],
      attrs: { src: "/api/pages/p1/assets/x", alt: " " },
      isEmbed: true,
    });
    A.splice(draft.blocks.b3, ["richText"], 3, 0, "B");
  });

  const outline = pageOutline(doc);
  const anchors = pageHeadingAnchors(doc);
  const headings = outline.filter((item) => item.kind === "heading");

  assert.equal(headings.length, anchors.length);
  assert.deepEqual(
    headings.map((h) => ({
      blockId: h.blockId,
      ordinal: h.ordinal,
      level: h.level,
      anchor: h.anchor,
    })),
    anchors.map((a) => ({
      blockId: a.blockId,
      ordinal: a.index,
      level: a.level,
      anchor: a.anchor,
    })),
  );
});

test("pageOutline projects mermaid diagrams, images, views, and dataframes in document order", () => {
  let doc = makeDoc(
    [
      {
        id: "b1",
        markdown:
          "## Architecture\n\n```mermaid\n---\ntitle: Launch Pipeline\n---\nflowchart LR\n  A --> B\n```",
      },
      {
        id: "b2",
        markdown: "### Screenshots",
      },
    ],
    {
      views: {
        v1: { title: "Latency Distribution", view_type: "vega-lite" },
      },
      sources: {
        s1: { name: "latency_summary.parquet" },
      },
    },
  );

  doc = A.change(doc, (draft) => {
    const b2Len = draft.blocks.b2.richText.length;
    A.splitBlock(draft.blocks.b2, ["richText"], b2Len, {
      type: "paragraph",
      parents: [],
      attrs: {},
    });
    A.splitBlock(draft.blocks.b2, ["richText"], b2Len + 1, {
      type: "image",
      parents: ["paragraph"],
      attrs: { src: "/api/pages/p1/assets/img-1", alt: "Dark mode header" },
      isEmbed: true,
    });
    draft.blocks.b3 = { position: "a2", richText: "" };
    A.splitBlock(draft.blocks.b3, ["richText"], 0, {
      type: "view",
      parents: [],
      attrs: { view_id: "v1" },
    });
    draft.blocks.b4 = { position: "a3", richText: "" };
    A.splitBlock(draft.blocks.b4, ["richText"], 0, {
      type: "dataframe",
      parents: [],
      attrs: { binding: { source_id: "s1" } },
    });
  });

  const outline = pageOutline(doc);
  assert.deepEqual(
    outline.map((item) =>
      item.kind === "heading"
        ? { kind: "heading", level: item.level, text: item.text, blockId: item.blockId }
        : {
            kind: "visual",
            visualKind: item.visualKind,
            label: item.label,
            blockId: item.blockId,
            ordinal: item.ordinal,
          },
    ),
    [
      { kind: "heading", level: 2, text: "Architecture", blockId: "b1" },
      {
        kind: "visual",
        visualKind: "mermaid",
        label: "Launch Pipeline",
        blockId: "b1",
        ordinal: 0,
      },
      { kind: "heading", level: 3, text: "Screenshots", blockId: "b2" },
      { kind: "visual", visualKind: "image", label: "Dark mode header", blockId: "b2", ordinal: 0 },
      {
        kind: "visual",
        visualKind: "view",
        label: "Latency Distribution",
        blockId: "b3",
        ordinal: 0,
      },
      {
        kind: "visual",
        visualKind: "dataframe",
        label: "latency_summary.parquet",
        blockId: "b4",
        ordinal: 0,
      },
    ],
  );
});

test("outlineItemForBlock resolves within a single block by caretOffset and across blocks", () => {
  const doc = makeDoc([
    {
      id: "b1",
      markdown: [
        "## First Section",
        "Opening prose under first section.",
        "## Second Section",
        "Closing prose under second section.",
      ].join("\n\n"),
    },
    { id: "b2", markdown: "Trailing paragraph in second block" },
  ]);

  const outline = pageOutline(doc);
  const order = orderedBlockIds(doc);
  const [first, second] = outline;
  assert.equal(first.kind, "heading");
  assert.equal(second.kind, "heading");
  assert.ok(second.offset > first.offset);

  // Caret in first section resolves to first heading.
  assert.equal(
    outlineItemForBlock(outline, order, "b1", { caretOffset: first.offset + 5 }),
    first.id,
  );
  // Caret in second section of the SAME block resolves to second heading.
  assert.equal(
    outlineItemForBlock(outline, order, "b1", { caretOffset: second.offset + 12 }),
    second.id,
  );
  // Caret in a subsequent block without headings maps to nearest preceding heading.
  assert.equal(outlineItemForBlock(outline, order, "b2"), second.id);
});
