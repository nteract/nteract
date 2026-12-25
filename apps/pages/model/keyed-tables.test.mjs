import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.ts";
import { projectReadContent } from "./read-content.ts";
import { rebaseEdits } from "./rebase-edits.ts";
import { readKeyedRows } from "./keyed-tables.ts";
import { documentFeatures } from "./schema-features.ts";
import { tableRowsInBlock } from "./table-rows.ts";
import { textPath } from "./richtext-format.ts";
import { decode, encode } from "./wordgard-doc.ts";

const PAGE_ID = "33333333-3333-4333-8333-333333333333";
const HOST = "ff".repeat(16);
const PERSON = "01".repeat(16);
const TRACKER = [
  "Intro",
  "",
  "| ID | Status | Owner |",
  "| --- | :---: | --- |",
  "| A-1 | Open | alice |",
  "| A-2 | Open |  |",
  "| A-3 | **Merged** | bob |",
  "",
  "Outro",
].join("\n");

function makePage(markdown = TRACKER) {
  const base = A.from(createPageData({ pageId: PAGE_ID, title: "Tracker" }), {
    actor: "aa".repeat(16),
  });
  return A.change(base, (draft) => initializePage(draft, markdown));
}
function edit(doc, operations, actor) {
  let result;
  const next = A.change(A.clone(doc, actor ? { actor } : undefined), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, edits: result.edits };
}
const blockId = (doc) => Object.keys(doc.blocks)[0];
const tableId = (doc) =>
  projectReadContent(doc).outline.find((entry) => entry.type === "table").node_id;
const keyed = (markdown) => {
  const doc = makePage(markdown);
  return edit(doc, [{ op: "upsert_rows", node_id: tableId(doc), key: "ID", rows: [{ ID: "A-1" }] }])
    .doc;
};
const rowsOf = (doc, selector = {}) => readKeyedRows(doc, selector, 100_000);
const infos = (doc) => tableRowsInBlock(doc, blockId(doc)).rows;
const rowInfo = (doc, key) => infos(doc).find((row) => row.cells[0].text === key);
/** What a person's typing at the end of a cell writes. */
const type = (doc, key, column, text) =>
  A.change(doc, (draft) =>
    A.splice(draft, textPath(blockId(doc)), rowInfo(doc, key).cells[column].end, 0, text),
  );
const refusal = (fn, check) =>
  assert.throws(fn, (error) => {
    check(error);
    return true;
  });

test("only the first keyed write stamps the Page, and the key survives the editor's codec", () => {
  const plain = makePage();
  assert.ok(!documentFeatures(plain).includes("keyed-tables"));
  const unkeyedEdit = edit(plain, [
    { op: "replace_match", node_id: infos(plain)[1].id, column: "Status", replacement: "Closed" },
  ]).doc;
  assert.ok(!documentFeatures(unkeyedEdit).includes("keyed-tables"));

  const doc = keyed();
  assert.ok(documentFeatures(doc).includes("keyed-tables"));
  assert.equal(tableId(doc), tableId(plain), "keying keeps the table's id");
  assert.deepEqual(
    infos(doc).map((row) => row.id),
    infos(plain).map((row) => row.id),
  );
  const spans = A.spans(doc, textPath(blockId(doc)));
  const again = decode(encode(decode(spans).doc)).doc;
  assert.ok(again.eq(decode(spans).doc));
  assert.equal(projectReadContent(doc).outline.find((e) => e.type === "table").summary.key, "ID");
});

test("an upsert writes named cells, adds rows at the end and leaves the rest alone", () => {
  const doc = keyed();
  const ids = infos(doc).map((row) => row.id);
  const { doc: next, edits } = edit(doc, [
    {
      op: "upsert_rows",
      node_id: tableId(doc),
      rows: [
        { ID: "A-2", Owner: "carol", Status: null },
        { ID: "A-9", Status: { md: "[Open](https://example.com)" }, Owner: 7 },
        { ID: " A-1 ", Status: "Open" },
      ],
    },
  ]);
  assert.deepEqual(edits, [
    { op: "upsert_rows", node_id: tableId(doc), updated: 1, inserted: 1, unchanged: 1 },
  ]);
  assert.deepEqual(rowsOf(next).rows, [
    { ID: "A-1", Status: "Open", Owner: "alice" },
    { ID: "A-2", Owner: "carol" },
    { ID: "A-3", Status: { md: "**Merged**" }, Owner: "bob" },
    { ID: "A-9", Status: { md: "[Open](https://example.com)" }, Owner: "7" },
  ]);
  assert.deepEqual(
    infos(next)
      .slice(0, ids.length)
      .map((row) => row.id),
    ids,
  );
  assert.equal(infos(next).at(-1).cells[1].align, "center", "a new row takes column alignment");
  assert.match(
    projectReadContent(next)
      .blocks.map((b) => b.markdown)
      .join("\n"),
    /Outro/,
  );
});

test("writing back what a read returned makes no change", () => {
  const doc = keyed(TRACKER.replace("alice", "a*b* $5 \\<b> [x](https://example.com)"));
  const { rows } = rowsOf(doc);
  const { doc: next, edits } = edit(doc, [{ op: "upsert_rows", node_id: tableId(doc), rows }]);
  assert.equal(edits[0].unchanged, 3);
  assert.equal(A.getChanges(doc, next).length, 0);
});

test("literal text stays literal, and a new literal drops the old value's link", () => {
  const doc = keyed(TRACKER.replace("bob", "[#12](https://example.com/12)"));
  const { doc: next } = edit(doc, [
    {
      op: "patch_rows",
      node_id: tableId(doc),
      rows: [
        { ID: "A-3", Owner: "#13", Status: "Closed" },
        { ID: "A-1", Owner: "*x* <b> $5 | y" },
      ],
    },
  ]);
  const read = rowsOf(next).rows;
  assert.equal(read[0].Owner, "*x* <b> $5 | y");
  assert.deepEqual(read[2], { ID: "A-3", Status: { md: "**Closed**" }, Owner: "#13" });
});

test("patch refuses a key no row has, delete reports it, and nothing is half applied", () => {
  const doc = keyed();
  const node_id = tableId(doc);
  refusal(
    () =>
      edit(doc, [
        {
          op: "patch_rows",
          node_id,
          rows: [
            { ID: "A-1", Status: "x" },
            { ID: "nope", Status: "y" },
          ],
        },
      ]),
    (error) => assert.equal(error.editReason, "row_not_found"),
  );
  const { doc: next, edits } = edit(doc, [
    { op: "delete_rows", node_id, keys: ["A-3", "nope", "A-1"] },
  ]);
  assert.deepEqual(edits, [{ op: "delete_rows", node_id, deleted: 2, missing: ["nope"] }]);
  assert.deepEqual(rowsOf(next).rows, [{ ID: "A-2", Status: "Open" }]);
});

test("refusals name what is wrong with a request", () => {
  const doc = keyed();
  const node_id = tableId(doc);
  const plain = makePage();
  for (const [target, op, reason] of [
    [
      plain,
      { op: "upsert_rows", node_id: tableId(plain), rows: [{ ID: "A-1" }] },
      "table_not_keyed",
    ],
    [doc, { op: "upsert_rows", node_id, rows: [{ Status: "x" }] }, "field_invalid"],
    [doc, { op: "upsert_rows", node_id, rows: [{ ID: "  " }] }, "field_invalid"],
    [doc, { op: "upsert_rows", node_id, rows: [{ ID: "A" }, { ID: " A" }] }, "field_invalid"],
    [doc, { op: "upsert_rows", node_id, rows: [{ ID: "A", Nope: 1 }] }, "column_not_found"],
    [doc, { op: "upsert_rows", node_id, rows: [{ ID: "A", Owner: ["x"] }] }, "field_invalid"],
    [doc, { op: "upsert_rows", node_id, rows: [{ ID: "A", Owner: "a\nb" }] }, "field_invalid"],
    [doc, { op: "upsert_rows", node_id, key: "Owner", rows: [{ ID: "A" }] }, "field_invalid"],
    [doc, { op: "patch_rows", node_id, key: "ID", rows: [{ ID: "A" }] }, "field_unexpected"],
  ])
    refusal(
      () => edit(target, [op]),
      (error) => assert.equal(error.editReason, reason, `${JSON.stringify(op)}: ${error.message}`),
    );
});

test("duplicate and empty keys are kept, read with an address, and never guessed at", () => {
  let doc = keyed();
  for (const [key, text] of [
    ["A-2", "A-1"],
    ["A-3", ""],
  ])
    doc = A.change(doc, (draft) => {
      const cell = rowInfo(doc, key).cells[0];
      A.splice(draft, textPath(blockId(doc)), cell.contentStart, key.length, text);
    });
  const node_id = tableId(doc);
  const read = rowsOf(doc);
  assert.equal(read.total, 3);
  assert.deepEqual(read.duplicate_keys, ["A-1"]);
  assert.equal(read.rows_without_key, 1);
  assert.deepEqual(
    read.rows.map((row) => row.node_id),
    infos(doc)
      .slice(1)
      .map((row) => row.id),
  );
  for (const op of [
    { op: "upsert_rows", node_id, rows: [{ ID: "A-1", Status: "x" }] },
    { op: "delete_rows", node_id, keys: ["A-1"] },
  ])
    refusal(
      () => edit(doc, [op]),
      (error) => assert.equal(error.editReason, "row_key_duplicate"),
    );
  // Rows with their own key are still editable beside them.
  const added = edit(doc, [{ op: "upsert_rows", node_id, rows: [{ ID: "A-5" }] }]).doc;
  assert.equal(rowsOf(added).total, 4);
});

test("two people keying different columns merge to the first one", () => {
  const doc = makePage();
  const node_id = tableId(doc);
  const one = edit(
    doc,
    [{ op: "upsert_rows", node_id, key: "Owner", rows: [{ Owner: "bob" }] }],
    HOST,
  ).doc;
  const two = edit(
    doc,
    [{ op: "upsert_rows", node_id, key: "ID", rows: [{ ID: "A-1" }] }],
    PERSON,
  ).doc;
  assert.equal(rowsOf(A.merge(A.clone(one), two)).key, "ID");
  assert.equal(rowsOf(A.merge(A.clone(two), one)).key, "ID");
});

test("reads filter by column, choose columns and page", () => {
  const doc = keyed();
  assert.deepEqual(
    rowsOf(doc, { where: { Status: "Open", Owner: null }, columns: ["Status"] }).rows,
    [{ ID: "A-2", Status: "Open" }],
  );
  assert.deepEqual(
    rowsOf(doc, { where: { Status: ["Merged"] } }).rows.map((r) => r.ID),
    ["A-3"],
  );
  const page = rowsOf(doc, { limit: 2 });
  assert.equal(page.next_offset, 2);
  assert.equal(rowsOf(doc, { offset: 2 }).rows.length, 1);
  const tight = readKeyedRows(doc, {}, 10);
  assert.equal(tight.rows.length, 1, "a budget still returns one row");
  assert.equal(tight.next_offset, 1);
  refusal(
    () => rowsOf(makePage()),
    (error) => assert.equal(error.code, "read_target_not_found"),
  );
  refusal(
    () => rowsOf(doc, { where: { Nope: 1 } }),
    (error) => assert.equal(error.code, "invalid_read_selector"),
  );
});

const upsert = (doc, rows) => [{ op: "upsert_rows", node_id: tableId(doc), rows }];
const rebased = (current, base, operations) =>
  edit(current, rebaseEdits(current, A.getHeads(base), operations).operations, HOST).doc;

test("a stale row write applies past prose, other rows and other cells of the same row", () => {
  const base = keyed();
  let current = A.clone(base, { actor: PERSON });
  current = A.change(current, (draft) => A.splice(draft, textPath(blockId(base)), 3, 0, "XX"));
  current = type(current, "A-1", 2, " smith");
  current = type(current, "A-3", 2, "by");
  const next = rebased(current, base, upsert(base, [{ ID: "A-1", Status: "Closed" }]));
  assert.deepEqual(rowsOf(next).rows[0], { ID: "A-1", Status: "Closed", Owner: "alice smith" });
  assert.equal(rowsOf(next).rows[2].Owner, "bobby");
});

test("a stale row write is refused, by row and column, when what it names changed", () => {
  const base = keyed();
  const fork = () => A.clone(base, { actor: PERSON });
  const setKey = (doc, key, text) =>
    A.change(doc, (draft) => {
      const cell = rowInfo(doc, key).cells[0];
      A.splice(draft, textPath(blockId(doc)), cell.contentStart, cell.text.length, text);
    });
  const drop = edit(
    base,
    [{ op: "delete_rows", node_id: tableId(base), keys: ["A-1"] }],
    PERSON,
  ).doc;
  const write = upsert(base, [{ ID: "A-1", Status: "Closed" }]);
  const remove = [{ op: "delete_rows", node_id: tableId(base), keys: ["A-1"] }];
  for (const [current, operations, expected] of [
    [type(fork(), "A-1", 1, "ed"), write, { reason: "cell_changed", key: "A-1", column: "Status" }],
    [type(fork(), "A-1", 2, "!"), remove, { reason: "cell_changed", key: "A-1", column: "Owner" }],
    [setKey(fork(), "A-1", "B-1"), write, { reason: "row_key_changed", key: "A-1" }],
    [setKey(fork(), "A-1", "B-1"), remove, { reason: "row_key_changed", key: "A-1" }],
    [drop, write, { reason: "row_deleted", key: "A-1" }],
  ])
    refusal(
      () => rebaseEdits(current, A.getHeads(base), operations),
      (error) => {
        assert.equal(error.code, "edit_conflict");
        assert.deepEqual(error.details.conflicts, [{ node_id: tableId(base), ...expected }]);
      },
    );
  // The same value from someone else is agreement, and a repeat delete is harmless.
  const same = type(fork(), "A-1", 1, "ed");
  assert.ok(rebaseEdits(same, A.getHeads(base), upsert(base, [{ ID: "A-1", Status: "Opened" }])));
  assert.equal(rowsOf(rebased(drop, base, remove)).total, 2);
});

test("typing merges with an upsert of another cell in the same row, in either order", () => {
  const base = keyed();
  for (const actor of [PERSON, "fe".repeat(16)]) {
    const typed = type(A.clone(base, { actor }), "A-1", 2, " smith");
    const agent = edit(
      base,
      upsert(base, [
        { ID: "A-1", Status: "Closed" },
        { ID: "A-2", Status: "Done" },
      ]),
      HOST,
    ).doc;
    for (const merged of [A.merge(A.clone(typed), agent), A.merge(A.clone(agent), typed)])
      assert.deepEqual(rowsOf(merged).rows.slice(0, 2), [
        { ID: "A-1", Status: "Closed", Owner: "alice smith" },
        { ID: "A-2", Status: "Done" },
      ]);
  }
});

test("a comment anchor stays on its words when an upsert rewrites around them", () => {
  const base = keyed(TRACKER.replace("alice", "waiting on alice today"));
  const path = textPath(blockId(base));
  const at = String(base.blocks[blockId(base)].richText).indexOf("alice");
  const [from, to] = [A.getCursor(base, path, at), A.getCursor(base, path, at + 5)];
  const { doc } = edit(
    base,
    upsert(base, [
      { ID: "A-1", Owner: "blocked on alice this week", Status: "Held" },
      { ID: "A-0", Owner: "zed" },
    ]),
  );
  const quote = String(doc.blocks[blockId(doc)].richText).slice(
    A.getCursorPosition(doc, path, from),
    A.getCursorPosition(doc, path, to),
  );
  assert.equal(quote, "alice");
  assert.equal(rowsOf(doc).rows[0].Owner, "blocked on alice this week");
});

test("typing at the end of the last row while an agent appends keeps the text", () => {
  // Both writes follow the same character, so Automerge orders them by actor:
  // the typed text can land at the end of the new row instead of its own.
  const base = keyed();
  const places = new Set();
  for (const actor of [PERSON, "fe".repeat(16)]) {
    const typed = type(A.clone(base, { actor }), "A-3", 2, "by");
    const agent = edit(base, upsert(base, [{ ID: "A-9", Owner: "zed" }]), "80".repeat(16)).doc;
    const one = A.merge(A.clone(typed), agent);
    const two = A.merge(A.clone(agent), typed);
    assert.deepEqual(rowsOf(one).rows, rowsOf(two).rows);
    const owners = rowsOf(one)
      .rows.slice(2)
      .map((row) => row.Owner);
    assert.equal(owners.join("").length, "bobbyzed".length);
    places.add(owners.join("|"));
  }
  assert.deepEqual([...places].sort(), ["bobby|zed", "bob|zedby"].sort());
});
