import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import {
  registerMobilePassages,
  selectedMobilePassage,
  selectedMobileRange,
} from "./mobile-passage.ts";
import { GardSelection } from "wordgard/state";
import { CellSelection, TableMap } from "wordgard/table";
import { currentForm } from "../model/richtext-test-support.mjs";
import { comment, newCommentsDoc } from "../model/comments-test-support.mjs";
import { admitCommentChanges } from "../model/comment-authority.ts";
import { projectReadComments } from "../model/read-comments.ts";
import { projectReadContent } from "../model/read-content.ts";
import { decode } from "../model/wordgard-doc.ts";
import { applyPageOperation } from "../model/page.ts";
import { applyCommentRewrites, moveComments } from "../model/move-nodes.ts";
import { inboxThreads } from "../worker/comment-inbox-push.ts";
import { captureCommentDraft, resolveCommentDraft } from "./comment-draft.ts";
import { wordgardCommentRanges, wordgardCommentSelection } from "./wordgard-collaboration.ts";

const path = ["blocks", "first", "richText"];
const markdown = `| Task | Owner | Status |
| --- | --- | --- |
| Billing | Jo | Needs review |
| Search | Mo | Needs review |
| Index | Lee | |`;

function fixture(source = markdown) {
  const page = A.change(
    A.from({ page_id: "demo", blocks: { first: { position: "a0", markdown: source } } }),
    currentForm,
  );
  const { doc, map } = decode(A.spans(page, path));
  const grid = TableMap.get(doc.content[0], 1);
  const cell = (row, column) => grid.cellAt(column, row);
  const draft = (first, last = first) => {
    const sel = CellSelection.create(doc, first, last);
    const pick = wordgardCommentSelection({ doc: page }, "first", null, map, sel);
    return captureCommentDraft(page, "first", pick);
  };
  function send(d) {
    const before = newCommentsDoc();
    const { comments } = comment(
      page,
      before,
      { ...resolveCommentDraft(page, d), body: "Check this" },
      {},
      { role: "commenter" },
    );
    const result = admitCommentChanges(before, A.getChanges(before, comments), "user:test", {
      role: "commenter",
    });
    assert.ok(result.ok, JSON.stringify(result.reason));
    return result.next;
  }
  return { page, doc, map, cell, draft, send };
}

test("legacy word comments get the right repeated cell and an addressable row without altering the quote", () => {
  const { page } = fixture();
  const { comments } = comment(page, newCommentsDoc(), {
    block_id: "first",
    selected_text: "review",
    occurrence: 2,
    body: "Why?",
  });
  const [thread] = projectReadComments(page, { include_messages: false }, comments);
  const { text, table } = thread.selectionContext;
  assert.equal(text, "review");
  assert.equal(table.cell, "Needs review");
  assert.equal(table.header, "Status");
  assert.equal(table.column, 2);
  assert.equal(table.row, 2);
  assert.deepEqual(table.headers, ["Task", "Owner", "Status"]);
  assert.deepEqual(table.cells, ["Search", "Mo", "Needs review"]);
  assert.equal(thread.messages, undefined);
  const [row] = projectReadContent(page, { node_ids: [table.row_id] }).nodes;
  assert.equal(row.table, thread.node_id);
  assert.deepEqual(row.cells, table.cells);
  assert.equal(inboxThreads(comments, page)[0].quote, "Search · Status — review (Needs review)");
  assert.equal(inboxThreads(comments)[0].quote, "review");
  const changed = A.change(page, (d) =>
    A.splice(d, path, d.blocks.first.richText.indexOf("Status"), 6, "Stage"),
  );
  assert.equal(
    projectReadComments(changed, {}, comments)[0].selectionContext.table.header,
    "Stage",
  );
});

test("a header returned as an edit selector never aliases a shorter column", () => {
  const prefix = "A".repeat(127);
  const header = prefix + " extended status";
  const { page } = fixture(
    `| Task | ${prefix}… | ${header} | ${"B".repeat(1025)} |
| --- | --- | --- | --- |
| Search | Needs review | Needs review | Extra |`,
  );
  const { comments } = comment(page, newCommentsDoc(), {
    block_id: "first",
    selected_text: "review",
    occurrence: 2,
    body: "Fix",
  });
  const { table } = projectReadComments(page, {}, comments)[0].selectionContext;
  assert.equal(table.header, header);
  assert.deepEqual(table.headers, ["Task", prefix + "…", header, null]);
  assert.equal(table.truncated, true);
  const changed = A.change(page, (d) => {
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "replace_match",
            node_id: table.row_id,
            column: table.header,
            match_text: "review",
            replacement: "QA",
          },
        ],
      },
    });
  });
  const [row] = projectReadContent(changed, { node_ids: [table.row_id] }).nodes;
  assert.deepEqual(row.cells, ["Search", "Needs review", "Needs QA", "Extra"]);
});

test("a whole-cell quote preserves line breaks and identifies an image-only cell", () => {
  const { page, cell, draft, send } = fixture(
    "| Task | Status |\n| --- | --- |\n| ![Icon](https://example.com/i.png) | Needs<br>review |",
  );
  const comments = send(draft(cell(1, 0), cell(1, 1)));
  const { table, text } = projectReadComments(page, {}, comments)[0].selectionContext;
  assert.deepEqual(table.cells, ["[Image]", "Needs\nreview"]);
  assert.equal(text, "[Image] | Needs\nreview");
});

test("a range across two tables cannot be mistaken for a cell rectangle", () => {
  const { doc, cell } = fixture(markdown + "\n\nBetween tables\n\n" + markdown);
  const second = doc.content[2];
  const start = doc.content[0].length + doc.content[1].length + 1;
  const other = TableMap.get(second, start).cellAt(1, 1);
  assert.equal(CellSelection.create(doc, cell(1, 1), other), null);
  const native = GardSelection.range(cell(1, 1) + 1, other + 1);
  assert.ok(!(CellSelection.normalize(native, doc) instanceof CellSelection));
});

test("a native phone range across two empty cells offers and captures the same rectangle", () => {
  const { page, doc, map, cell, draft } = fixture("| A | B |\n| --- | --- |\n| | |");
  const dom = new JSDOM("<article><wg-content><span></span><span></span></wg-content></article>");
  const article = dom.window.document.querySelector("article");
  const contentDOM = article.firstElementChild;
  const [first, last] = contentDOM.children;
  const editor = {
    contentDOM,
    state: { doc },
    posAtDOM: (node) => cell(1, node === first ? 0 : 1) + 1,
  };
  const forget = registerMobilePassages(editor, { doc: page }, "first", () => map);
  try {
    dom.window.getSelection().setBaseAndExtent(first, 0, last, 0);
    assert.ok(selectedMobileRange(article));
    assert.deepEqual(selectedMobilePassage(article).draft, draft(cell(1, 0), cell(1, 1)));
  } finally {
    forget();
    dom.window.close();
  }
});

test("a short middle row keeps the selected columns aligned after a cell deletion", () => {
  const { page, cell, draft, send } = fixture();
  const comments = send(draft(cell(1, 1), cell(3, 2)));
  const start = page.blocks.first.richText.indexOf("Mo") + 2;
  const short = A.change(page, (d) => A.splice(d, path, start, 1 + "Needs review".length, ""));
  const { text, table } = projectReadComments(short, {}, comments)[0].selectionContext;
  assert.deepEqual(table.rows[1].cells, ["Search", "Mo", ""]);
  assert.equal(text, "Jo | Needs review\nMo | (empty)\nLee | (empty)");
});

test("a cell rectangle covers exactly the selected columns in either direction, including empty cells", () => {
  const { page, map, cell, draft, send } = fixture();
  const forward = draft(cell(2, 1), cell(3, 2));
  assert.deepEqual(forward, draft(cell(3, 2), cell(2, 1)));
  assert.deepEqual(forward, draft(cell(2, 2), cell(3, 1)));
  const comments = send(forward);
  const { text, table } = projectReadComments(page, {}, comments)[0].selectionContext;
  assert.equal(text, "Mo | Needs review\nLee | (empty)");
  assert.equal(table.column_count, 2);
  assert.equal(table.row_count, 2);
  assert.deepEqual(
    table.rows.map((r) => r.cells[0]),
    ["Search", "Index"],
  );
  assert.deepEqual(
    table.rows.map((r) => r.row_id),
    projectReadContent(page)
      .outline[0].rows.slice(2)
      .map((r) => r.node_id),
  );
  const ranges = wordgardCommentRanges(page, "first", map, [
    { target: forward.target, id: "thread", state: "open" },
  ]);
  assert.deepEqual(
    ranges.map((r) => r.from),
    [cell(2, 1), cell(2, 2), cell(3, 1), cell(3, 2)],
  );
  assert.equal(
    inboxThreads(comments, page)[0].quote,
    "Search · Owner | Status (2×2) — Mo | Needs review / Lee | (empty)",
  );
  assert.deepEqual(comments.schema.features, ["comment-cells", "comment-quote"]);
});

test("cell markers follow edited values, detach on deletion and never drift onto the next cell", () => {
  const { page, cell, draft, send } = fixture();
  const d = draft(cell(2, 1));
  const comments = send(d);
  const start = page.blocks.first.richText.indexOf("Mo");
  const changed = A.change(page, (x) => A.splice(x, path, start, 2, "Ada"));
  assert.equal(projectReadComments(changed, {}, comments)[0].selectionContext.text, "Ada");
  const removed = A.change(changed, (x) => A.splice(x, path, start - 1, 4, ""));
  assert.deepEqual(projectReadComments(removed, {}, comments)[0].selectionContext, {
    status: "detached",
  });
  assert.throws(() => resolveCommentDraft(removed, d), /removed or replaced/);
});

test("whole row, header and empty selections have distinct bounds", () => {
  const { page, cell, draft, send } = fixture();
  const pick = (...cells) =>
    projectReadComments(page, {}, send(draft(...cells)))[0].selectionContext;
  assert.equal(pick(cell(2, 0), cell(2, 2)).text, "Search | Mo | Needs review");
  assert.equal(pick(cell(0, 2)).table.row, 0);
  const empty = pick(cell(3, 2));
  assert.equal(empty.text, "(empty)");
  assert.equal(empty.table.cell, "");
});

test("bounded context keeps the addressed column and declares omitted rows and text", () => {
  const row = (v) => "| " + Array.from({ length: 17 }, (_, i) => v + i).join(" | ") + " |";
  const source = [
    row("h"),
    "| " + "--- | ".repeat(17),
    ...Array.from({ length: 11 }, () => row("x".repeat(127) + "🌊")),
  ].join("\n");
  const { page, cell, draft, send } = fixture(source);
  const comments = send(draft(cell(1, 16), cell(11, 16)));
  const { table, text } = projectReadComments(page, {}, comments)[0].selectionContext;
  assert.equal(table.truncated, true);
  assert.equal(table.row_count, 11);
  assert.equal(table.rows.length, 8);
  assert.equal(table.headers[table.column - table.column_start], "h16");
  assert.equal(table.cell, "x".repeat(127) + "…");
  assert.match(text, /…$/);
});

test("moving a table moves the rectangle and its saved excerpt with it", () => {
  const { page, cell, draft, send } = fixture(markdown + "\n\nMove above");
  const comments = send(draft(cell(1, 1), cell(2, 2)));
  const state = moveComments(comments);
  const [table, para] = projectReadContent(page).outline;
  const moved = A.change(page, (d) => {
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "move_nodes", node_id: table.node_id, after_node_id: para.node_id }],
      },
      comments: state,
    });
  });
  const after = A.change(comments, (d) => {
    applyCommentRewrites(d, state.rewrites);
  });
  const [thread] = projectReadComments(moved, {}, after);
  assert.equal(thread.selectionContext.text, "Jo | Needs review\nMo | Needs review");
  assert.equal(thread.selectionContext.table.row_count, 2);
  assert.equal(after.threads[thread.id].target.quote, thread.selectionContext.text);
});
