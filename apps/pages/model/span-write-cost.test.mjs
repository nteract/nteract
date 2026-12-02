// A block's span writes must not grow the document when they change nothing
// but one attribute. Automerge's updateSpans compared a mark that spans
// several text runs (bold over plain and code text) piece by piece, removed
// it and wrote it again on every write; each write then read more mark state
// and a block an agent edited often got slower with every edit.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.mjs";
import { projectReadContent } from "./read-content.mjs";

const pageId = "77777777-7777-4777-8777-777777777777";
const item = (i) =>
  `- [ ] **Step ${i}: move \`svc-${i}\`** and check **alerts** in [the runbook](https://example.org/${i})`;
const LIST = Array.from({ length: 16 }, (_, i) => item(i + 1)).join("\n");

test("toggling a task item by id writes only its checked attribute", () => {
  let doc = A.change(A.from(createPageData({ pageId, title: "Plan" })), (draft) =>
    initializePage(draft, LIST),
  );
  const node_id = projectReadContent(doc).outline[0].items[0].node_id;
  const added = [];
  for (let i = 0; i < 12; i++) {
    const before = A.stats(doc).numOps;
    doc = A.change(doc, (draft) =>
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: { operations: [{ op: "set_node", node_id, attrs: { checked: i % 2 === 0 } }] },
      }),
    );
    assert.equal(projectReadContent(doc, { node_ids: [node_id] }).nodes[0].checked, i % 2 === 0);
    added.push(A.stats(doc).numOps - before);
  }
  // One attribute write per tick, and the same count every time.
  assert.ok(Math.max(...added) <= 4, `ops per tick: ${added.join(", ")}`);
  assert.equal(new Set(added).size, 1, `ops per tick: ${added.join(", ")}`);
});
