import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  AGENT_PRESENCE as P,
  expiry,
  idleAt,
  markedNode,
  readTargets,
  stateAt,
  transition,
  writeTargets,
} from "./agent-presence.ts";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  appendBlock,
  orderedBlockIds,
} from "./page.ts";
import { textPath } from "./richtext.ts";
import { readTool } from "../worker/tool-reads.ts";
import { revisionTable } from "../worker/revisions-fixture.mjs";
import { resolvePeerSelection } from "./presence.ts";
import { nodeAddresses } from "./addresses.ts";

const target = [{ kind: "block", block_id: "b" }];
const read = (at) => ({ type: "read", at, targets: target });
const write = (at) => ({ type: "write", at, targets: target });
const tick = (at) => ({ type: "tick", at });

test("transition covers every state and event", () => {
  // hidden
  assert.equal(transition(null, tick(0)), null);
  assert.equal(transition(null, { type: "read", at: 0, targets: [] }), null);
  assert.equal(transition(null, { type: "write", at: 0, targets: [] }), null);
  assert.equal(transition(null, read(0)).state, "reading");
  assert.equal(transition(null, write(0)).state, "active");

  // reading
  const reading = transition(null, read(1000));
  assert.equal(transition(reading, tick(1000 + P.readingMs - 1)), reading);
  assert.equal(transition(reading, tick(1000 + P.readingMs)), null);
  assert.equal(transition(reading, write(2000)).state, "active");
  assert.equal(transition(reading, read(2000)).since, 2000);

  // active
  const active = transition(null, write(1000));
  assert.equal(transition(active, tick(1000 + P.activeMs - 1)), active);
  const idle = transition(active, tick(1000 + P.activeMs));
  assert.equal(idle.state, "idle");
  const again = transition(active, write(5000));
  assert.equal(again.state, "active");
  assert.equal(again.seq, active.seq + 1);
  assert.equal(transition(active, read(5000)).state, "reading");
  // A write with no target (set_title) keeps the caret and resets its clock.
  const kept = transition(active, { type: "write", at: 9000, targets: [] });
  assert.deepEqual(kept.targets, active.targets);
  assert.equal(kept.lastCall, 9000);

  // idle
  assert.equal(transition(idle, tick(1000 + P.idleMs - 1)), idle);
  assert.equal(transition(idle, tick(1000 + P.idleMs)), null);
  assert.equal(transition(idle, write(50_000)).state, "active");
  assert.equal(transition(idle, read(50_000)).state, "reading");

  assert.throws(() => transition(null, { type: "mystery", at: 0 }), /Unknown/);
});

test("fade and expiry follow the state, and stateAt applies them to a published record", () => {
  const active = transition(null, write(0));
  assert.equal(idleAt(active), P.activeMs);
  assert.equal(expiry(active), P.idleMs);
  // Ticking at the published times walks the same lifetime the host sees.
  let record = active;
  const seen = [record.state];
  for (const now of [idleAt(active), expiry(active)]) {
    record = transition(record, tick(now));
    if (record && record.state !== seen.at(-1)) seen.push(record.state);
  }
  assert.deepEqual(seen, ["active", "idle"]);
  assert.equal(record, null);
  // A reader with the record and a clock derives the state without the host.
  assert.equal(stateAt(active, P.activeMs - 1), "active");
  assert.equal(stateAt(active, P.activeMs), "idle");
  assert.equal(stateAt(active, P.idleMs - 1), "idle");
  assert.equal(stateAt(active, P.idleMs), null);
  const idle = transition(active, tick(P.activeMs));
  assert.equal(idleAt(idle), P.activeMs);
  assert.equal(expiry(idle), P.idleMs);
  const reading = transition(null, read(5));
  assert.equal(idleAt(reading), null);
  assert.equal(expiry(reading), 5 + P.readingMs);
  assert.equal(stateAt(reading, 5 + P.readingMs - 1), "reading");
  assert.equal(stateAt(reading, 5 + P.readingMs), null);
  assert.equal(expiry(null), Infinity);
  assert.equal(idleAt(null), null);
  assert.equal(stateAt(null, 0), null);
});

function fixture(markdown) {
  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Presence" }));
  doc = A.change(doc, (d) => initializePage(d, markdown));
  return { doc, id: orderedBlockIds(doc)[0] };
}
function edit(doc, operations) {
  let targets;
  const after = A.change(doc, (d) => {
    const trace = [];
    applyPageOperation(d, { operation: "edit_page", arguments: { operations }, trace });
    targets = writeTargets(d, trace);
  });
  return { after, targets };
}
const resolve = (doc, t) =>
  resolvePeerSelection(doc, {
    block_id: t.block_id,
    start: t.start,
    end: t.end,
    heads: A.getHeads(doc),
  });

test("a replace_match caret covers the new text and follows a concurrent edit", () => {
  const { doc, id } = fixture("Ship on Monday to five users.");
  const { after, targets } = edit(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "Monday",
      replacement: "Tuesday morning",
    },
  ]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, "text");
  let range = resolve(after, targets[0]);
  assert.equal(range.quote, "Tuesday morning");
  // Someone types before the replacement; the selection moves with its text.
  const moved = A.change(after, (d) => A.splice(d, textPath(id), 1, 0, "Plan: "));
  range = resolve(moved, targets[0]);
  assert.equal(range.quote, "Tuesday morning");
  assert.equal(range.start_utf16, "\ufffcPlan: Ship on ".length);
});

test("a deletion is a caret, format_match selects its range, block ops target the block", () => {
  const { doc, id } = fixture("Keep this and drop that.");
  const node = nodeAddresses(doc, id)[0];
  let { after, targets } = edit(doc, [
    { op: "replace_match", node_id: node, match_text: " and drop that", replacement: "" },
  ]);
  assert.equal(resolve(after, targets[0]).kind, "caret");
  ({ after, targets } = edit(after, [
    { op: "format_match", node_id: node, match_text: "Keep", add: { highlight: "green" } },
  ]));
  assert.equal(resolve(after, targets[0]).quote, "Keep");
  // An insert with no anchor writes into the last block: its target is the
  // inserted range there, from the new paragraph's marker.
  const appended = edit(A.clone(after), [{ op: "insert_markdown", markdown: "More words" }]);
  assert.equal(appended.targets[0].kind, "text");
  assert.equal(appended.targets[0].block_id, id);
  assert.equal(resolve(appended.after, appended.targets[0]).quote, "\nMore words");
  let newBlockId;
  after = A.change(after, (d) => {
    newBlockId = appendBlock(d, "New block");
  });
  // The last operation of a batch wins; a trailing op with no trace target
  // keeps the earlier target. Targets name blocks by key, as browsers do.
  ({ after, targets } = edit(after, [
    { op: "format_match", node_id: node, match_text: "this", add: { strong: true } },
    { op: "set_title", title: "Renamed" },
  ]));
  assert.equal(targets[0].kind, "text");
  const deleted = edit(after, [
    { op: "delete_node", node_id: nodeAddresses(after, newBlockId)[0] },
  ]);
  // A block-kind target carries a cursor on the place the operation wrote,
  // and an agent reads the node now standing there: the empty paragraph a
  // block keeps once its last node is deleted.
  assert.deepEqual(Object.keys(deleted.targets[0]).sort(), ["at", "block_id", "kind"]);
  assert.equal(deleted.targets[0].block_id, newBlockId);
  assert.equal(
    markedNode(deleted.after, deleted.targets[0]),
    nodeAddresses(deleted.after, newBlockId)[0],
  );
});

test("a block-kind target names the node the operation wrote, not its block's first", () => {
  const { doc, id } = fixture("First.\n\nSecond.\n\nThird.");
  const [first, second, third] = nodeAddresses(doc, id);
  const { after, targets } = edit(doc, [{ op: "delete_node", node_id: second }]);
  assert.equal(targets[0].kind, "block");
  // The deleted node is gone; the marker sits on the node that took its place.
  assert.equal(markedNode(after, targets[0]), third);
  assert.notEqual(markedNode(after, targets[0]), first);
  // It follows that node through a later edit ahead of it.
  const typed = A.change(after, (d) => A.splice(d, textPath(id), 1, 0, "Plan: "));
  assert.equal(markedNode(typed, targets[0]), third);
  // A target with no place, or whose block is gone, names nothing.
  assert.equal(markedNode(after, { kind: "block", block_id: id }), null);
  assert.equal(markedNode(after, { ...targets[0], block_id: "gone" }), null);
});

async function readBody(doc, args) {
  const result = await readTool(
    doc,
    "read_page",
    { page_id: "page_fixture", ...args },
    { revisions: revisionTable() },
  );
  assert.equal(result.status, 200);
  return result.body;
}

test("targeted reads produce passages or hits; broad reads produce none", async () => {
  const { doc, id } = fixture(
    "## Rollout\n\nShip on Tuesday.\n\n## Open questions\n\nShould carets fade out?\n\nAnother fade here.",
  );
  assert.deepEqual(readTargets(doc, { page_id: "page_fixture" }, await readBody(doc, {})), []);
  const outline = { include_content: false };
  assert.deepEqual(readTargets(doc, outline, await readBody(doc, outline)), []);

  const section = { section: "Open questions" };
  const [passage] = readTargets(doc, section, await readBody(doc, section));
  assert.equal(passage.kind, "passage");
  const text = resolve(doc, passage).quote;
  assert.match(text, /^Open questions/);
  assert.match(text, /Another fade here\./);
  assert.doesNotMatch(text, /Ship on/);

  const search = { search: ["fade"] };
  const hits = readTargets(doc, search, await readBody(doc, search));
  assert.deepEqual(
    hits.map((hit) => [hit.kind, resolve(doc, hit).quote]),
    [
      ["hit", "fade"],
      ["hit", "fade"],
    ],
  );
  const anyCase = { search: ["FADE"] };
  assert.equal(readTargets(doc, anyCase, await readBody(doc, anyCase)).length, 2);
  // Both sections share a block; only the named section's hits are marked.
  const scoped = { section: "Rollout", search: ["o"], context_nodes: 0 };
  assert.deepEqual(
    readTargets(doc, scoped, await readBody(doc, scoped)).map((hit) => resolve(doc, hit).quote),
    ["o", "o", "o"],
  );
  const many = { search: ["e"] };
  assert.deepEqual(readTargets(doc, many, await readBody(doc, many)), []);

  const nodes = { node_ids: [nodeAddresses(doc, id)[3]] };
  const [one] = readTargets(doc, nodes, await readBody(doc, nodes));
  assert.equal(one.kind, "passage");
  assert.equal(one.block_id, id);
  assert.equal(resolve(doc, one).quote, "Should carets fade out?");
  assert.deepEqual(readTargets(doc, { ...nodes, include_content: false }, {}), []);
});

test("a table row's or list item's id reads that row or item as a passage", async () => {
  const { doc } = fixture("| A | B |\n| --- | --- |\n| a1 | b1 |\n\n- first\n- second");
  const { outline } = await readBody(doc, { include_content: false });
  const table = outline.entries.find((entry) => entry.type === "table");
  const list = outline.entries.find((entry) => entry.type === "bullet-list");
  for (const [id, quote] of [
    [table.rows[1].node_id, /a1[\s\S]*b1/],
    [list.items[1].node_id, /^second$/],
  ]) {
    const args = { node_ids: [id] };
    const [one] = readTargets(doc, args, await readBody(doc, args));
    assert.equal(one.kind, "passage");
    assert.match(resolve(doc, one).quote, quote);
  }
});
