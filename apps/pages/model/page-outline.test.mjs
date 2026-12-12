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
  const doc = makeDoc([
    { id: "b1", markdown: "## Executive Summary\n\nIntro text" },
    { id: "b2", markdown: "## Notes\n\n### Details\n\n## Notes" },
  ]);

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
        markdown: "## Architecture\n\n```mermaid\nflowchart LR\n  A --> B\n```",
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

  // Add an image embed, a view block, and a dataframe block via Automerge markers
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
      { kind: "visual", visualKind: "mermaid", label: "Flowchart", blockId: "b1", ordinal: 0 },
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

test("outlineItemForBlock maps body paragraphs to their nearest preceding heading and respects includeVisuals", () => {
  const doc = makeDoc([
    { id: "b0", markdown: "Lead paragraph before headings" },
    { id: "b1", markdown: "## Section One" },
    { id: "b2", markdown: "```mermaid\nsequenceDiagram\n  A->>B: Hi\n```" },
    { id: "b3", markdown: "Body paragraph under Section One" },
    { id: "b4", markdown: "## Section Two" },
    { id: "b5", markdown: "Body paragraph under Section Two" },
  ]);

  const outline = pageOutline(doc);
  const order = orderedBlockIds(doc);

  // Body paragraph b3 maps to Section One (not the mermaid diagram)
  assert.equal(outlineItemForBlock(outline, order, "b3"), "h:b1:0");
  // Mermaid block b2 maps directly to its visual item when visuals are enabled
  assert.equal(
    outlineItemForBlock(outline, order, "b2", { includeVisuals: true }),
    "v:mermaid:b2:0",
  );
  // When visuals are hidden, mermaid block b2 falls back to Section One
  assert.equal(outlineItemForBlock(outline, order, "b2", { includeVisuals: false }), "h:b1:0");
  // Body paragraph b5 maps to Section Two
  assert.equal(outlineItemForBlock(outline, order, "b5"), "h:b4:0");
  // Lead paragraph before any heading maps to the first heading
  assert.equal(outlineItemForBlock(outline, order, "b0"), "h:b1:0");
});
