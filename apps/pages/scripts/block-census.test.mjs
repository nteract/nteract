import test from "node:test";
import assert from "node:assert/strict";
import { serialize } from "node:v8";
import * as A from "@automerge/automerge";
import { appendBlock, createPageData, initializePage } from "../model/page.ts";
import { DocStore } from "../sync/doc-store.ts";
import { hostTreeOf } from "../sync/host-handle.ts";
import { blockReport, censusFromRows, summarize } from "./block-census.ts";

const PAGE_ID = "00000000-0000-4000-8000-000000000001";
const DOCUMENT_ID = "38qG5pb6BWSEVj7sSyHcxjZE2AqN";

function fixturePage() {
  return A.change(A.from(createPageData({ pageId: PAGE_ID, title: "Census" })), (draft) => {
    initializePage(draft, "# Heading\n\nFirst paragraph.\n\nSecond paragraph.", "block-a");
    appendBlock(draft, "", "block-b");
    appendBlock(draft, "Third paragraph.", "block-c");
  });
}

test("blockReport counts blocks, top-level nodes per block and blank blocks", () => {
  assert.deepEqual(blockReport(fixturePage()), {
    blocks: 3,
    nodes_per_block: [3, 1, 1],
    blank_blocks: 1,
    one_node_per_block: false,
  });
});

test("blockReport marks a multi-block Page stored one node per block", () => {
  const doc = A.change(A.from(createPageData({ pageId: PAGE_ID })), (draft) => {
    initializePage(draft, "One.", "block-a");
    appendBlock(draft, "Two.", "block-b");
  });
  assert.equal(blockReport(doc).one_node_per_block, true);
  const single = A.change(A.from(createPageData({ pageId: PAGE_ID })), (draft) =>
    initializePage(draft, "One.", "block-a"),
  );
  assert.equal(blockReport(single).one_node_per_block, false);
});

test("censusFromRows reads a Page from V8-serialized Durable Object rows", async () => {
  const doc = fixturePage();
  const rows = new Map();
  const store = {
    load: async (key) => rows.get(`plain/${key}`),
    saveMany: async (entries) => {
      for (const [key, value] of entries) rows.set(`plain/${key}`, value);
    },
    remove: async (key) => void rows.delete(`plain/${key}`),
    list: async (prefix) =>
      [...rows.keys()].filter((k) => k.startsWith(`plain/${prefix}`)).map((k) => k.slice(6)),
  };
  await new DocStore(store).append(hostTreeOf(DOCUMENT_ID), A.save(doc), A.getHeads(doc));
  rows.set("host/document", {
    pageId: PAGE_ID,
    documentId: DOCUMENT_ID,
    recordStorage: "automerge",
  });
  const serialized = [...rows].map(([k, v]) => ({ k, v: serialize(v) }));

  const census = await censusFromRows("Page:fixture", serialized);
  assert.deepEqual(census, {
    object: "Page:fixture",
    page_id: PAGE_ID,
    state: "active",
    read: "ok",
    ...blockReport(doc),
  });

  const withoutHistory = await censusFromRows(
    "Page:empty",
    serialized.filter(({ k }) => !k.startsWith("plain/")),
  );
  assert.equal(withoutHistory.read, "no_history");
});

test("summarize counts multi-block Pages and the blocks-per-Page distribution", () => {
  const page = (blocks, nodes, blank = 0) => ({
    object: "Page:x",
    page_id: PAGE_ID,
    state: "active",
    read: "ok",
    blocks,
    nodes_per_block: nodes,
    blank_blocks: blank,
    one_node_per_block: blocks > 1 && nodes.every((n) => n === 1),
  });
  const summary = summarize([
    page(1, [4]),
    page(2, [1, 1]),
    page(2, [3, 1], 1),
    page(10, Array(10).fill(2)),
    { object: "Page:y", page_id: null, state: null, read: "no_storage" },
  ]);
  assert.deepEqual(summary, {
    pages: 5,
    read: 4,
    unread: { no_storage: 1 },
    by_state: { active: 4, unknown: 1 },
    multi_block: 3,
    with_blank_block: 1,
    one_node_per_block: 1,
    blocks_per_page: { 1: 1, 2: 2, 10: 1 },
  });
});
