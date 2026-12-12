import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { pageHeadingAnchors } from "./heading-anchors.ts";
import { orderedBlockIds } from "./order.ts";
import { outlineItemForBlock, pageOutline } from "./page-outline.ts";
import { richFromSource } from "./richtext-test-support.mjs";

function makeDoc(blocks) {
  let doc = A.init();
  doc = A.change(doc, (draft) => {
    draft.blocks = {};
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

  assert.equal(outline.length, anchors.length);
  assert.deepEqual(
    outline.map((h) => ({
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
  assert.ok(second.offset > first.offset);

  assert.equal(
    outlineItemForBlock(outline, order, "b1", { caretOffset: first.offset + 5 }),
    first.id,
  );
  assert.equal(
    outlineItemForBlock(outline, order, "b1", { caretOffset: second.offset + 12 }),
    second.id,
  );
  assert.equal(outlineItemForBlock(outline, order, "b2"), second.id);
});
