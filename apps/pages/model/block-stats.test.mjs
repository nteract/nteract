import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { appendBlock, createPageData, initializePage } from "./page.ts";
import { blockReport } from "./block-stats.ts";

const PAGE_ID = "00000000-0000-4000-8000-000000000001";
const page = (build) => A.change(A.from(createPageData({ pageId: PAGE_ID })), build);

test("blockReport counts blocks, top-level nodes per block and blank blocks", () => {
  const doc = page((draft) => {
    initializePage(draft, "# Heading\n\nFirst paragraph.\n\nSecond paragraph.", "block-a");
    appendBlock(draft, "", "block-b");
    appendBlock(draft, "Third paragraph.", "block-c");
  });
  assert.deepEqual(blockReport(doc), {
    blocks: 3,
    nodes_per_block: [3, 1, 1],
    blank_blocks: 1,
    one_node_per_block: false,
  });
});

test("blockReport marks only a multi-block Page stored one node per block", () => {
  const split = page((draft) => {
    initializePage(draft, "One.", "block-a");
    appendBlock(draft, "Two.", "block-b");
  });
  assert.equal(blockReport(split).one_node_per_block, true);
  const single = page((draft) => initializePage(draft, "One.", "block-a"));
  assert.equal(blockReport(single).one_node_per_block, false);
});
