import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.ts";
import { OUTLINE_MAX_ITEMS, projectReadContent } from "./read-content.ts";
import { projectReadChanges } from "./read-changes.ts";
import { guardPassageEdits } from "./passage-edits.ts";
import { guardCommentIntent } from "./comment-guard.ts";
import { textPath } from "./richtext-format.ts";
import { editRefusalFields } from "../worker/edit-refusal.ts";

const PAGE_ID = "33333333-3333-4333-8333-333333333333";

function makePage(markdown, actor = "aa".repeat(16)) {
  const base = A.from(createPageData({ pageId: PAGE_ID, title: "Tracker" }), { actor });
  return A.change(base, (draft) => initializePage(draft, markdown));
}

function edit(doc, operations, actor) {
  let result;
  const next = A.change(A.clone(doc, actor ? { actor } : undefined), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
}

function editTarget(doc, baseHeads, operations) {
  const guarded = guardPassageEdits(doc, baseHeads, operations);
  return edit(doc, guarded.operations);
}

function tableInfo(doc, tableIdx = 0) {
  const read = projectReadContent(doc);
  const tables = read.outline.filter((e) => e.type === "table");
  const entry = tables[tableIdx];
  assert.ok(entry, `table ${tableIdx} should exist`);
  return {
    tableId: entry.node_id,
    rowIds: entry.rows.map((r) => r.node_id),
    entry,
    markdown: read.blocks.map((b) => b.markdown).join("\n\n"),
  };
}

const SAMPLE_TABLE = [
  "| Item | Status | Owner |",
  "| :--- | :---: | ---: |",
  "| #5316 | Open | alice |",
  "| #5317 | Open |  |",
  "| #5318 | Merged | bob |",
].join("\n");

test("read_page and read_page_changes expose stable row node_ids (header first) without duplicating content", () => {
  const doc = makePage(`Intro\n\n${SAMPLE_TABLE}\n\nOutro`);
  const { tableId, rowIds, entry } = tableInfo(doc);
  assert.equal(entry.summary.rows, 4);
  assert.equal(entry.summary.columns, 3);
  assert.equal(rowIds.length, 4);
  assert.equal(new Set([tableId, ...rowIds]).size, 5, "table and all 4 rows have distinct ids");
  assert.ok(rowIds.every((id) => typeof id === "string" && id.includes("@")));

  const expectedRows = [
    { node_id: rowIds[0], is_header: true },
    ...rowIds.slice(1).map((node_id) => ({ node_id })),
  ];
  assert.deepEqual(entry.rows, expectedRows);

  // Reading by table_id returns the same unbounded rows alongside markdown.
  const byNode = projectReadContent(doc, { node_ids: [tableId] });
  assert.deepEqual(byNode.nodes[0].rows, expectedRows);

  // A row id reads that row alone; the outline carries its table.
  const byRow = projectReadContent(doc, { node_ids: [rowIds[1]] });
  assert.deepEqual(byRow.nodes, [
    {
      node_id: rowIds[1],
      type: "table-row",
      heading_path: [],
      table: tableId,
      row: 1,
      markdown: "| #5316 | Open | alice |",
      cells: ["#5316", "Open", "alice"],
    },
  ]);
  assert.deepEqual(byRow.blocks, []);
  assert.deepEqual(byRow.outline[0].rows, expectedRows);
  assert.deepEqual(
    byRow.outline.map((e) => e.node_id),
    [tableId],
  );
  assert.deepEqual(byRow.selection, { type: "nodes", node_ids: [rowIds[1]], complete: true });

  // read_page_changes includes rows on changed table nodes.
  const baseHeads = A.getHeads(doc);
  const { doc: after } = edit(doc, [
    { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "Merged" },
  ]);
  const delta = projectReadChanges(after, { since_heads: baseHeads });
  assert.equal(delta.changes.length, 1);
  assert.deepEqual(delta.changes[0].rows, expectedRows);
});

test("a truncated outline still identifies the header and a table read includes every row", () => {
  const doc = makePage(
    ["| Name |", "| --- |", ...Array(OUTLINE_MAX_ITEMS).fill("| Lee |")].join("\n"),
  );
  const { entry, tableId } = tableInfo(doc);
  assert.equal(entry.rows_truncated, true);
  assert.equal(entry.rows.length, OUTLINE_MAX_ITEMS);
  assert.equal(entry.rows[0].is_header, true);
  const [table] = projectReadContent(doc, { node_ids: [tableId] }).nodes;
  assert.equal(table.rows.length, OUTLINE_MAX_ITEMS + 1);
  assert.deepEqual(table.rows.slice(0, OUTLINE_MAX_ITEMS), entry.rows);
  assert.equal(table.rows.at(-1).is_header, undefined);
});

test("row-scoped replace_match with column updates whole cells (including empty cells) and preserves row & table ids", () => {
  const doc = makePage(SAMPLE_TABLE);
  const { tableId, rowIds } = tableInfo(doc);

  // Replace a repeated value ("Open") without needing occurrence, fill an empty cell,
  // and write inline Markdown in a third cell — all keeping every row_id intact.
  const { doc: next } = edit(doc, [
    { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "In review" },
    { op: "replace_match", node_id: rowIds[2], column: "Owner", replacement: "carol" },
    {
      op: "replace_match",
      node_id: rowIds[2],
      column: "Status",
      replacement_markdown: "**Ready** (`ok`)",
    },
  ]);

  const after = tableInfo(next);
  assert.equal(after.tableId, tableId);
  assert.deepEqual(after.rowIds, rowIds);
  assert.match(after.markdown, /\| #5316 \| In review \| alice \|/);
  assert.match(after.markdown, /\| #5317 \| \*\*Ready\*\* \(`ok`\) \| carol \|/);
  assert.match(after.markdown, /\| #5318 \| Merged \| bob \|/);
});

test("column + match_text scopes replace_match and format_match to a single cell", () => {
  const doc = makePage("| Col A | Col B |\n| --- | --- |\n| status open | status open |");
  const { rowIds } = tableInfo(doc);

  // Without column, "open" appears twice in the row; with column, it is unique.
  const { doc: edited } = edit(doc, [
    {
      op: "replace_match",
      node_id: rowIds[1],
      column: "Col B",
      match_text: "open",
      replacement: "closed",
    },
    {
      op: "format_match",
      node_id: rowIds[1],
      column: "Col A",
      match_text: "open",
      add: { strong: true },
    },
  ]);
  const md = tableInfo(edited).markdown;
  assert.match(md, /\| status \*\*open\*\* \| status closed \|/);

  // format_match with column and no match_text formats the entire non-empty cell.
  const { doc: bolded } = edit(edited, [
    { op: "format_match", node_id: rowIds[1], column: "Col B", add: { em: true } },
  ]);
  assert.match(tableInfo(bolded).markdown, /\| status \*\*open\*\* \| \*status closed\* \|/);
});

test("short ragged row is padded in place on column write; over-wide row is refused with 400 ragged_table", () => {
  // Build a table, then splice out row 1's last cell marker to produce a short ragged row.
  const doc = makePage("| A | B | C |\n| --- | --- | --- |\n| a1 | b1 |  |\n| a2 | b2 | c2 |");
  const key = Object.keys(doc.blocks)[0];
  const shortDoc = A.change(A.clone(doc), (draft) => {
    const spans = A.spans(draft, textPath(key));
    let pos = 0;
    let cellCount = 0;
    let targetPos = -1;
    for (const span of spans) {
      if (span.type === "block") {
        if (String(span.value?.type) === "table-cell") {
          cellCount++;
          if (cellCount === 3) {
            targetPos = pos;
            break;
          }
        }
        pos += 1;
      } else {
        pos += span.value.length;
      }
    }
    assert.ok(targetPos >= 0);
    A.splice(draft, textPath(key), targetPos, 1);
  });

  const { tableId, rowIds } = tableInfo(shortDoc);
  const { doc: padded } = edit(shortDoc, [
    { op: "replace_match", node_id: rowIds[1], column: "C", replacement: "c1" },
  ]);
  const afterPad = tableInfo(padded);
  assert.equal(afterPad.tableId, tableId);
  assert.deepEqual(afterPad.rowIds, rowIds);
  assert.match(afterPad.markdown, /\| a1 \| b1 \| c1 \|/);
  assert.match(afterPad.markdown, /\| a2 \| b2 \| c2 \|/);

  // Now build an over-wide row (4 cells under a 3-column header).
  const wideDoc = A.change(A.clone(doc), (draft) => {
    const spans = A.spans(draft, textPath(key));
    let pos = 0;
    let rowCount = 0;
    let insertAt = -1;
    for (const span of spans) {
      if (span.type === "block") {
        if (String(span.value?.type) === "table-row") {
          rowCount++;
          if (rowCount === 3) {
            insertAt = pos;
            break;
          }
        }
        pos += 1;
      } else {
        pos += span.value.length;
      }
    }
    assert.ok(insertAt >= 0);
    A.splitBlock(draft, textPath(key), insertAt, {
      type: new A.ImmutableString("table-cell"),
      parents: [new A.ImmutableString("table"), new A.ImmutableString("table-row")],
      attrs: {},
      isEmbed: false,
    });
    A.splice(draft, textPath(key), insertAt + 1, 0, "extra");
  });
  const wideInfo = tableInfo(wideDoc);
  let err;
  try {
    edit(wideDoc, [
      { op: "replace_match", node_id: wideInfo.rowIds[1], column: "B", replacement: "x" },
    ]);
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(err.editReason, "ragged_table");
  assert.notEqual(err.status, 409);
  assert.match(err.message, /replace_nodes/);
});

test("insert_markdown after a row_id inserts GFM rows in place, preserves ids/alignment, and rejects column mismatch", () => {
  const doc = makePage(`${SAMPLE_TABLE}\n\nAfter`);
  const { tableId, rowIds } = tableInfo(doc);

  // Insert after header row (becomes row 1) and append two rows after last row in one batch.
  const { doc: inserted, result } = edit(doc, [
    {
      op: "insert_markdown",
      after_node_id: rowIds[0],
      markdown: "| #5300 | **Top** | `kilo` |",
    },
    {
      op: "insert_markdown",
      after_node_id: rowIds[3],
      markdown: "| #5319 | A \\| B | dave |\n| #5320 |  | eve |",
    },
  ]);

  const after = tableInfo(inserted);
  assert.equal(after.tableId, tableId);
  assert.equal(after.rowIds.length, 7);
  // Pre-existing row ids survived in their exact shifted positions.
  assert.equal(after.rowIds[0], rowIds[0]);
  assert.equal(after.rowIds[2], rowIds[1]);
  assert.equal(after.rowIds[3], rowIds[2]);
  assert.equal(after.rowIds[4], rowIds[3]);
  // Receipt returned the newly minted row ids so the next request needs no read.
  assert.deepEqual(result.edits[0].nodes, [after.rowIds[1]]);
  assert.deepEqual(result.edits[1].nodes, [after.rowIds[5], after.rowIds[6]]);
  assert.equal(result.edits[0].table, tableId);
  assert.match(after.markdown, /\| #5300 \| \*\*Top\*\* \| `kilo` \|/);
  assert.match(after.markdown, /\| #5319 \| A \\\| B \| dave \|/);
  assert.match(after.markdown, /\| #5320 \|  \| eve \|/);

  // Inserting after tableId (top-level) still adds a paragraph AFTER the table.
  const { doc: afterTable } = edit(inserted, [
    { op: "insert_markdown", after_node_id: tableId, markdown: "Paragraph below table" },
  ]);
  assert.match(tableInfo(afterTable).markdown, /\| #5320 \|  \| eve \|\n\nParagraph below table/);

  // Column-count mismatch refuses with 400 table_column_mismatch.
  let mismatchErr;
  try {
    edit(doc, [{ op: "insert_markdown", after_node_id: rowIds[1], markdown: "| only | two |" }]);
  } catch (e) {
    mismatchErr = e;
  }
  assert.equal(mismatchErr.status, 400);
  assert.equal(mismatchErr.code, "table_column_mismatch");
  assert.deepEqual(editRefusalFields(mismatchErr), {
    edit_index: 0,
    op: "insert_markdown",
    field: "markdown",
  });

  // Non-row Markdown or separator row is refused with field_invalid.
  for (const bad of ["Just a paragraph", "| --- | --- | --- |", "| a | b | c |\n\n| d | e | f |"]) {
    assert.throws(
      () => edit(doc, [{ op: "insert_markdown", after_node_id: rowIds[1], markdown: bad }]),
      (e) => e.editReason === "field_invalid",
    );
  }
});

test("delete_node removes body rows in place and refuses header row, cross-table, mixed, and reversed ranges", () => {
  const doc = makePage(`${SAMPLE_TABLE}\n\n| X | Y |\n| --- | --- |\n| 1 | 2 |`);
  const t0 = tableInfo(doc, 0);
  const t1 = tableInfo(doc, 1);

  // Delete rows 1..2 of table 0; header and row 3 keep their exact ids.
  const { doc: deleted, result } = edit(doc, [
    { op: "delete_node", node_id: t0.rowIds[1], through_node_id: t0.rowIds[2] },
  ]);
  assert.equal(result.edits[0].type, "table-row");
  assert.equal(result.edits[0].deleted, 2);
  const after = tableInfo(deleted, 0);
  assert.equal(after.tableId, t0.tableId);
  assert.deepEqual(after.rowIds, [t0.rowIds[0], t0.rowIds[3]]);
  assert.doesNotMatch(after.markdown, /#5316|#5317/);
  assert.match(after.markdown, /#5318/);

  // Refusals: header row, reversed range, cross-table, and row+top-level mix.
  for (const op of [
    { op: "delete_node", node_id: t0.rowIds[0] },
    { op: "delete_node", node_id: t0.rowIds[0], through_node_id: t0.rowIds[1] },
    { op: "delete_node", node_id: t0.rowIds[2], through_node_id: t0.rowIds[1] },
    { op: "delete_node", node_id: t0.rowIds[1], through_node_id: t1.rowIds[1] },
    { op: "delete_node", node_id: t0.rowIds[1], through_node_id: t0.tableId },
    { op: "delete_node", node_id: t0.tableId, through_node_id: t0.rowIds[1] },
  ]) {
    assert.throws(() => edit(doc, [op]), { status: 400, code: "invalid_delete" });
  }
});

test("row ids are refused with wrong_address_kind by non-row ops and comments; column selector validates cleanly", () => {
  const doc = makePage(`Intro\n\n${SAMPLE_TABLE}`);
  const { tableId, rowIds } = tableInfo(doc);
  const introId = projectReadContent(doc).outline[0].node_id;

  // Non-row ops refuse row_id with 400 wrong_address_kind (not invalid_target).
  for (const op of [
    { op: "replace_nodes", node_id: rowIds[1], markdown: "| a | b | c |" },
    { op: "move_nodes", node_id: rowIds[1], after_node_id: rowIds[2] },
    { op: "set_node", node_id: rowIds[1], match_text: "Open", type: "paragraph" },
    { op: "set_image", node_id: rowIds[1], alt: "x" },
    { op: "insert_image", after_node_id: rowIds[1], asset_id: "a".repeat(64), alt: "" },
    {
      op: "insert_node",
      after_node_id: rowIds[1],
      node: { type: "view", attrs: { view_id: "v1" } },
    },
  ]) {
    assert.throws(() => edit(doc, [op]), { status: 400, code: "wrong_address_kind" });
  }

  // Comments stay out of PR 1: row_id gives wrong_address_kind.
  assert.throws(
    () =>
      guardCommentIntent(
        doc,
        "manage_page_comment",
        { action: "add", node_id: rowIds[1], body: "hi", selected_text: "Open" },
        A.getHeads(doc),
      ),
    { status: 400, code: "wrong_address_kind" },
  );

  // column on a non-row id, unknown column, and duplicate header.
  assert.throws(
    () =>
      edit(doc, [{ op: "replace_match", node_id: introId, column: "Status", replacement: "x" }]),
    (e) => e.editReason === "field_invalid",
  );
  assert.throws(
    () =>
      edit(doc, [{ op: "replace_match", node_id: tableId, column: "Status", replacement: "x" }]),
    (e) => e.editReason === "field_invalid",
  );
  assert.throws(
    () =>
      edit(doc, [{ op: "replace_match", node_id: rowIds[1], column: "Missing", replacement: "x" }]),
    (e) => e.editReason === "column_not_found",
  );

  const dupHeader = makePage("| Status | Status | Status |\n| --- | --- | --- |\n| a | b | c |");
  const dupRows = tableInfo(dupHeader).rowIds;
  assert.throws(
    () =>
      edit(dupHeader, [
        { op: "replace_match", node_id: dupRows[1], column: "Status", replacement: "x" },
      ]),
    {
      editReason: "column_ambiguous",
      message: /Column "Status" appears 3 times in the table header/,
    },
  );
});

test("conflict_scope target: row insert vs cell edit in another row both land", () => {
  const base = makePage(SAMPLE_TABLE);
  const baseHeads = A.getHeads(base);
  const { tableId, rowIds } = tableInfo(base);

  // Agent A inserts a row before row 1 AND appends a row after row 3.
  const { doc: current } = edit(base, [
    { op: "insert_markdown", after_node_id: rowIds[0], markdown: "| #5300 | New | zero |" },
    { op: "insert_markdown", after_node_id: rowIds[3], markdown: "| #5319 | New | dave |" },
  ]);

  // Agent B edits Status on row 1 using baseHeads under conflict_scope: target.
  const { doc: merged } = editTarget(current, baseHeads, [
    { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "Merged" },
  ]);
  const after = tableInfo(merged);
  assert.equal(after.tableId, tableId);
  assert.match(after.markdown, /\| #5300 \| New \| zero \|/);
  assert.match(after.markdown, /\| #5316 \| Merged \| alice \|/);
  assert.match(after.markdown, /\| #5319 \| New \| dave \|/);
});

test("conflict_scope target: deleting a row conflicts with a concurrent cell edit to that same row", () => {
  const base = makePage(SAMPLE_TABLE);
  const baseHeads = A.getHeads(base);
  const { rowIds } = tableInfo(base);

  const { doc: current } = edit(base, [{ op: "delete_node", node_id: rowIds[1] }]);

  assert.throws(
    () =>
      editTarget(current, baseHeads, [
        { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "Merged" },
      ]),
    (e) =>
      e.status === 409 &&
      e.code === "edit_conflict" &&
      e.details?.conflicts?.[0]?.reason === "target_structure_changed",
  );
});

test("conflict_scope target: two agents editing different cells of the same row both land", () => {
  const base = makePage(SAMPLE_TABLE);
  const baseHeads = A.getHeads(base);
  const { tableId, rowIds } = tableInfo(base);

  // Agent A edits Owner on row 1.
  const { doc: current } = edit(base, [
    { op: "replace_match", node_id: rowIds[1], column: "Owner", replacement: "zoe" },
  ]);

  // Agent B edits Status on the SAME row from baseHeads under conflict_scope: target.
  const { doc: merged } = editTarget(current, baseHeads, [
    { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "Merged" },
  ]);
  const after = tableInfo(merged);
  assert.equal(after.tableId, tableId);
  assert.deepEqual(after.rowIds, rowIds);
  assert.match(after.markdown, /\| #5316 \| Merged \| zoe \|/);
});

test("conflict_scope target: whole-table column-count rewrite conflicts with a concurrent row edit", () => {
  const base = makePage(SAMPLE_TABLE);
  const baseHeads = A.getHeads(base);
  const { tableId, rowIds } = tableInfo(base);

  const { doc: current } = edit(base, [
    {
      op: "replace_nodes",
      node_id: tableId,
      markdown:
        "| Item | Status | Owner | Extra |\n| --- | --- | --- | --- |\n| #5316 | Open | alice | ok |",
    },
  ]);

  assert.throws(
    () =>
      editTarget(current, baseHeads, [
        { op: "replace_match", node_id: rowIds[1], column: "Status", replacement: "Merged" },
      ]),
    (e) =>
      e.status === 409 &&
      e.code === "edit_conflict" &&
      e.details?.conflicts?.[0]?.reason === "target_structure_changed",
  );
});

test("conflict_scope target: empty cell fill lands past unrelated row insert, conflicts if another agent filled it", () => {
  const base = makePage(SAMPLE_TABLE);
  const baseHeads = A.getHeads(base);
  const { rowIds } = tableInfo(base);

  // Unrelated row insert does not block filling row 2's empty Owner cell.
  const { doc: withNewRow } = edit(base, [
    { op: "insert_markdown", after_node_id: rowIds[3], markdown: "| #5319 | New | dave |" },
  ]);
  const { doc: filled } = editTarget(withNewRow, baseHeads, [
    { op: "replace_match", node_id: rowIds[2], column: "Owner", replacement: "carol" },
  ]);
  assert.match(tableInfo(filled).markdown, /\| #5317 \| Open \| carol \|/);
  assert.match(tableInfo(filled).markdown, /\| #5319 \| New \| dave \|/);

  // Another agent filling that same empty cell conflicts with target_text_changed.
  const { doc: filledByOther } = edit(base, [
    { op: "replace_match", node_id: rowIds[2], column: "Owner", replacement: "other" },
  ]);
  assert.throws(
    () =>
      editTarget(filledByOther, baseHeads, [
        { op: "replace_match", node_id: rowIds[2], column: "Owner", replacement: "carol" },
      ]),
    (e) =>
      e.status === 409 &&
      e.code === "edit_conflict" &&
      e.details?.conflicts?.[0]?.reason === "target_text_changed",
  );
});

test("conflict_scope target: deleting adjacent rows or post-table paragraphs does not bounce edits to surviving rows", () => {
  const fourRowTable = [
    "| Item | Status |",
    "| --- | --- |",
    "| R1 | Open |",
    "| R2 | Open |",
    "| R3 | Open |",
    "| R4 | Open |",
    "",
    "Trailing paragraph.",
  ].join("\n");
  const base = makePage(fourRowTable);
  const baseHeads = A.getHeads(base);
  const read = projectReadContent(base);
  const { tableId, rowIds } = tableInfo(base);
  const trailingId = read.outline[1].node_id;
  const [, r1, r2, r3, r4] = rowIds;

  // 1. delete R2 vs stale edit to R1 (row above) -> lands.
  const delR2 = edit(base, [{ op: "delete_node", node_id: r2 }]).doc;
  const landR1 = editTarget(delR2, baseHeads, [
    { op: "replace_match", node_id: r1, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR1).markdown, /\| R1 \| Merged \|/);
  assert.doesNotMatch(tableInfo(landR1).markdown, /\| R2 \|/);

  // 2. delete R2 vs stale edit to R3 (row below) -> lands.
  const landR3AfterR2 = editTarget(delR2, baseHeads, [
    { op: "replace_match", node_id: r3, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR3AfterR2).markdown, /\| R3 \| Merged \|/);

  // 3. delete R3 vs stale edit to R1 (not adjacent) -> lands.
  const delR3 = edit(base, [{ op: "delete_node", node_id: r3 }]).doc;
  const landR1AfterR3 = editTarget(delR3, baseHeads, [
    { op: "replace_match", node_id: r1, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR1AfterR3).markdown, /\| R1 \| Merged \|/);

  // 4. delete R4 (last row) vs stale edit to R3 -> lands.
  const delR4 = edit(base, [{ op: "delete_node", node_id: r4 }]).doc;
  const landR3AfterR4 = editTarget(delR4, baseHeads, [
    { op: "replace_match", node_id: r3, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR3AfterR4).markdown, /\| R3 \| Merged \|/);
  assert.doesNotMatch(tableInfo(landR3AfterR4).markdown, /\| R4 \|/);

  // 5. delete paragraph after the table vs stale edit to R4 (last row) -> lands.
  const delTrailing = edit(base, [{ op: "delete_node", node_id: trailingId }]).doc;
  const landR4AfterDelPara = editTarget(delTrailing, baseHeads, [
    { op: "replace_match", node_id: r4, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR4AfterDelPara).markdown, /\| R4 \| Merged \|/);
  assert.doesNotMatch(tableInfo(landR4AfterDelPara).markdown, /Trailing paragraph/);

  // 6. insert paragraph after the table vs stale edit to R4 (last row) -> lands.
  const insAfterTable = edit(base, [
    { op: "insert_markdown", after_node_id: tableId, markdown: "Inserted below." },
  ]).doc;
  const landR4AfterInsPara = editTarget(insAfterTable, baseHeads, [
    { op: "replace_match", node_id: r4, column: "Status", replacement: "Merged" },
  ]).doc;
  assert.match(tableInfo(landR4AfterInsPara).markdown, /\| R4 \| Merged \|/);
  assert.match(tableInfo(landR4AfterInsPara).markdown, /Inserted below/);
});

test("a row read alone writes back unchanged: insert_markdown after it, and each cell by column", () => {
  const doc = makePage(
    [
      "## Tracker",
      "",
      "| Item | Status \\| note | Owner |",
      "| :--- | :---: | ---: |",
      "| **#5316** `a\\|b` | Open | [alice](https://example.com) |",
      "| #5317 | Open |  |",
    ].join("\n"),
  );
  const { tableId, rowIds } = tableInfo(doc);
  const read = (id, at = doc) => projectReadContent(at, { node_ids: [id] }).nodes[0];
  const header = read(rowIds[0]);
  assert.deepEqual(header, {
    node_id: rowIds[0],
    type: "table-row",
    heading_path: ["Tracker"],
    table: tableId,
    row: 0,
    is_header: true,
    markdown: "| Item | Status \\| note | Owner |",
    cells: ["Item", "Status | note", "Owner"],
  });
  for (const [row, id] of rowIds.entries()) {
    const before = read(id);
    assert.equal(before.row, row);
    // insert_markdown after the row takes its markdown as a new row.
    const { doc: next, result } = edit(doc, [
      { op: "insert_markdown", after_node_id: id, markdown: before.markdown },
    ]);
    const [fresh] = result.edits[0].nodes;
    // Even a copy of the header is a data row at its new position.
    const { is_header, ...original } = before;
    assert.equal(is_header, row === 0 ? true : undefined);
    assert.deepEqual({ ...read(fresh, next), node_id: id, row }, original);
    // Each cell, written whole by its column, leaves the row as it was.
    if (row === 0) continue;
    let rewritten = doc;
    for (const [index, column] of header.cells.entries())
      rewritten = edit(rewritten, [
        { op: "replace_match", node_id: id, column, replacement_markdown: before.cells[index] },
      ]).doc;
    assert.deepEqual(read(id, rewritten), before);
    assert.equal(tableInfo(rewritten).markdown, tableInfo(doc).markdown);
  }
});

test("row ids read with their table's other named nodes in document order", () => {
  const doc = makePage(`Intro\n\n${SAMPLE_TABLE}\n\n- one\n- two`);
  const { tableId, rowIds } = tableInfo(doc);
  const list = projectReadContent(doc).outline.find((e) => e.type === "bullet-list");
  const read = projectReadContent(doc, {
    node_ids: [list.items[1].node_id, rowIds[3], tableId, rowIds[1]],
  });
  assert.deepEqual(
    read.nodes.map((n) => [n.type, n.node_id]),
    [
      ["table", tableId],
      ["table-row", rowIds[1]],
      ["table-row", rowIds[3]],
      ["list-item", list.items[1].node_id],
    ],
  );
  assert.deepEqual(
    read.outline.map((e) => e.node_id),
    [tableId, list.node_id],
  );
  // Without content, named rows still resolve and nodes stays empty.
  const outlineOnly = projectReadContent(doc, { node_ids: [rowIds[2]], include_content: false });
  assert.deepEqual(outlineOnly.nodes, []);
  assert.deepEqual(
    outlineOnly.outline.map((e) => e.node_id),
    [tableId],
  );
  // With section or search, node_ids takes block ids only.
  assert.throws(() => projectReadContent(doc, { node_ids: [rowIds[1]], search: ["Open"] }), {
    status: 400,
    code: "invalid_read_selector",
  });
});

test("a row id in a block this build can't place reads as not found, not a crash", () => {
  const doc = makePage("| a | b |\n| --- | --- |\n| After | 2 |\n| Next | 3 |");
  const { rowIds } = tableInfo(doc);
  const key = Object.keys(doc.blocks)[0];
  const damaged = A.change(A.clone(doc), (draft) =>
    A.splitBlock(draft, textPath(key), draft.blocks[key].richText.indexOf("After") + 2, {
      type: new A.ImmutableString("future-chart"),
      parents: ["table", "table-row", "table-cell"].map((p) => new A.ImmutableString(p)),
      attrs: {},
      isEmbed: false,
    }),
  );
  for (const id of rowIds)
    assert.throws(() => projectReadContent(damaged, { node_ids: [id] }), {
      status: 404,
      code: "read_target_not_found",
    });
});

test("a row holding an image reads alone, and the write side refuses its markdown", () => {
  const doc = makePage("| a | b |\n| - | - |\n| ![alt](https://example.com/x.png) y | z |");
  const { rowIds } = tableInfo(doc);
  const [row] = projectReadContent(doc, { node_ids: [rowIds[1]] }).nodes;
  assert.equal(row.markdown, "| ![alt](https://example.com/x.png) y | z |");
  assert.deepEqual(row.cells, ["![alt](https://example.com/x.png) y", "z"]);
  assert.throws(
    () => edit(doc, [{ op: "insert_markdown", after_node_id: rowIds[1], markdown: row.markdown }]),
    { code: "invalid_edit_selector" },
  );
  assert.throws(
    () =>
      edit(doc, [
        {
          op: "replace_match",
          node_id: rowIds[1],
          column: "a",
          replacement_markdown: row.cells[0],
        },
      ]),
    { code: "invalid_edit_selector" },
  );
});

test("a row read alone gives each cell as the serializer writes it", () => {
  const doc = makePage(
    [
      "| Text | Code |",
      "| --- | --- |",
      "| use \\`foo | bar |",
      "| a \\| x | `p \\| q` |",
      "| \\:- | \\:--: |",
      "|  | only |",
      "| \\$x | y\\$ |",
    ].join("\n"),
  );
  const { tableId, rowIds } = tableInfo(doc);
  const read = (id, at = doc) => projectReadContent(at, { node_ids: [id] }).nodes[0];
  // Each row's line is its line of the table's own Markdown.
  const tableLines = read(tableId).markdown.split("\n");
  rowIds.forEach((id, row) =>
    assert.equal(read(id).markdown, tableLines[row === 0 ? 0 : row + 1], `row ${row}`),
  );
  // Each cell reports the same escaped literal dollars as the complete row.
  const dollars = read(rowIds[5]);
  assert.equal(dollars.markdown, "| \\$x | y\\$ |");
  assert.deepEqual(dollars.cells, ["\\$x", "y\\$"]);
  const backtick = read(rowIds[1]);
  assert.deepEqual(backtick.cells, ["use \\`foo", "bar"]);
  assert.equal(backtick.markdown, "| use \\`foo | bar |");
  const pipes = read(rowIds[2]);
  assert.deepEqual(pipes.cells, ["a | x", "`p | q`"]);
  assert.equal(pipes.markdown, "| a \\| x | `p \\| q` |");
  const dashes = read(rowIds[3]);
  assert.deepEqual(dashes.cells, [":-", ":--:"]);
  assert.equal(dashes.markdown, "| :- | :--: |");
  const empty = read(rowIds[4]);
  assert.deepEqual(empty.cells, ["", "only"]);
  // Every body row writes back unchanged, and every cell by its column.
  for (const id of rowIds.slice(1)) {
    const before = read(id);

    const { doc: next, result } = edit(doc, [
      { op: "insert_markdown", after_node_id: id, markdown: before.markdown },
    ]);
    const [fresh] = result.edits[0].nodes;
    assert.deepEqual({ ...read(fresh, next), node_id: id, row: before.row }, before);
    let rewritten = doc;
    for (const [index, column] of ["Text", "Code"].entries())
      rewritten = edit(rewritten, [
        { op: "replace_match", node_id: id, column, replacement_markdown: before.cells[index] },
      ]).doc;
    assert.deepEqual(read(id, rewritten), before);
  }
});

test("row insertion treats unmatched backticks as text and keeps pipes inside matched code spans", () => {
  const doc = makePage("| First | Second |\n| --- | --- |");
  const [after_node_id] = tableInfo(doc).rowIds;
  for (const [markdown, expected] of [
    ["| use `foo | value |", ["use \\`foo", "value"]],
    ["| `x | y` | value |", ["`x | y`", "value"]],
    ["| ``x ` | y`` | value |", ["`` x ` | y ``", "value"]],
  ]) {
    const { doc: next, result } = edit(doc, [{ op: "insert_markdown", after_node_id, markdown }]);
    const [row] = projectReadContent(next, { node_ids: result.edits[0].nodes }).nodes;
    assert.deepEqual(row.cells, expected);
  }
});

test("a short ragged row reads padded to the table's width", () => {
  const doc = makePage("| A | B | C |\n| --- | --- | --- |\n| a1 | b1 |  |\n| a2 | b2 | c2 |");
  const key = Object.keys(doc.blocks)[0];
  const { rowIds } = tableInfo(doc);
  const row = doc.blocks[key].richText.indexOf("b1") + 2;
  // Row 1's last cell is empty: its marker is the character after "b1".
  const shortDoc = A.change(A.clone(doc), (draft) => A.splice(draft, textPath(key), row, 1));
  const [short] = projectReadContent(shortDoc, { node_ids: [rowIds[1]] }).nodes;
  assert.deepEqual(short.cells, ["a1", "b1", ""]);
  assert.equal(short.markdown, "| a1 | b1 |  |");
  assert.equal(tableInfo(shortDoc).entry.summary.columns, 3);
});

test("replace_match and format_match with column on a table node_id name the table's row IDs", () => {
  const doc = makePage(SAMPLE_TABLE);
  const { tableId, rowIds } = tableInfo(doc);
  for (const op of [
    { op: "replace_match", node_id: tableId, column: "Status", replacement: "Done" },
    {
      op: "format_match",
      node_id: tableId,
      column: "Status",
      match_text: "Open",
      add: { strong: true },
    },
  ]) {
    assert.throws(
      () => edit(doc, [op]),
      (error) => {
        assert.equal(error.editReason, "field_invalid");
        assert.match(error.message, /outline\.entries\[i\]\.rows\[\]\.node_id/);
        assert.match(error.message, /not the table's node_id/);
        assert.ok(error.message.includes(`${rowIds[0]} (header), ${rowIds.slice(1).join(", ")}`));
        return true;
      },
    );
  }
});
