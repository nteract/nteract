import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.ts";
import { nodeAddresses } from "./addresses.ts";
import { mermaidSyntaxWarnings, touchedEditNodeIds } from "./mermaid-warning.ts";

function page(markdown, title = "Mermaid test") {
  return A.change(A.from(createPageData({ pageId: "p1", title })), (draft) =>
    initializePage(draft, markdown),
  );
}

test("valid mermaid diagrams, empty mermaid blocks, and non-mermaid code blocks produce no warnings", () => {
  const doc = page(
    [
      "```mermaid",
      "flowchart TD",
      "  A[Start] --> B[End]",
      "```",
      "",
      "```Mermaid",
      "sequenceDiagram",
      "  Alice->>Bob: Hello",
      "```",
      "",
      "```mermaid",
      "   ",
      "```",
      "",
      "```python",
      "not valid mermaid -> [unclosed",
      "```",
    ].join("\n"),
  );
  assert.deepEqual(mermaidSyntaxWarnings(doc), []);
});

test("invalid mermaid syntax reports node_id, line, column, and parse error message", () => {
  const doc = page(
    ["Intro paragraph.", "", "```mermaid", "flowchart TD", "  A[Start --> B[End]", "```"].join(
      "\n",
    ),
  );
  const blockId = Object.keys(doc.blocks)[0];
  const diagramNodeId = nodeAddresses(doc, blockId)[1];
  const warnings = mermaidSyntaxWarnings(doc);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "mermaid_syntax_error");
  assert.equal(warnings[0].node_id, diagramNodeId);
  assert.equal(warnings[0].line, 2);
  assert.equal(warnings[0].column, 16);
  assert.match(warnings[0].message, /Parse error on line 2/);
  assert.ok(warnings[0].suggested_action.length > 0);
});

test("unknown diagram type emits mermaid_syntax_error without zero line/column", () => {
  const doc = page("```mermaid\nnotADiagram\n  foo --> bar\n```");
  const warnings = mermaidSyntaxWarnings(doc);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "mermaid_syntax_error");
  assert.equal("line" in warnings[0], false);
  assert.equal("column" in warnings[0], false);
  assert.match(warnings[0].message, /No diagram type detected/i);
});

test("nested mermaid diagram inside a blockquote reports the enclosing top-level node_id", () => {
  const doc = page("> ```mermaid\n> flowchart TD\n>   A[Broken --> B\n> ```");
  const blockId = Object.keys(doc.blocks)[0];
  const quoteNodeId = nodeAddresses(doc, blockId)[0];
  const warnings = mermaidSyntaxWarnings(doc);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].node_id, quoteNodeId);
});

function applyEdits(doc, operations) {
  let result;
  const next = A.change(doc, (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
}

test("touchedEditNodeIds scopes edit_page checks to touched nodes and catches insert, replace_match, and set_node", () => {
  let doc = page(
    ["Keep this paragraph.", "", "```mermaid", "flowchart TD", "  A[Broken --> B", "```"].join(
      "\n",
    ),
  );
  const blockId = Object.keys(doc.blocks)[0];
  const [paraId] = nodeAddresses(doc, blockId);

  // Editing an unrelated paragraph must not re-warn on the untouched broken diagram.
  const paraEdit = applyEdits(doc, [
    {
      op: "replace_match",
      node_id: paraId,
      match_text: "Keep this paragraph.",
      replacement: "Updated paragraph.",
    },
  ]);
  doc = paraEdit.doc;
  assert.deepEqual(mermaidSyntaxWarnings(doc, touchedEditNodeIds(paraEdit.result)), []);

  // Inserting a broken mermaid block via insert_markdown warns on the inserted node.
  const insertEdit = applyEdits(doc, [
    {
      op: "insert_markdown",
      markdown: "```mermaid\nflowchart TD\n  X[Bad --> Y\n```",
    },
  ]);
  doc = insertEdit.doc;
  const insertWarnings = mermaidSyntaxWarnings(doc, touchedEditNodeIds(insertEdit.result));
  assert.equal(insertWarnings.length, 1);
  assert.equal(insertWarnings[0].node_id, insertEdit.result.edits[0].nodes[0]);

  // Inserting a valid mermaid block then breaking it with replace_match warns.
  const validInsert = applyEdits(doc, [
    {
      op: "insert_markdown",
      markdown: "```mermaid\nflowchart TD\n  A[Good] --> B[Ok]\n```",
    },
  ]);
  doc = validInsert.doc;
  assert.deepEqual(mermaidSyntaxWarnings(doc, touchedEditNodeIds(validInsert.result)), []);

  const validDiagramId = validInsert.result.edits[0].nodes[0];
  const breakEdit = applyEdits(doc, [
    {
      op: "replace_match",
      node_id: validDiagramId,
      match_text: "A[Good]",
      replacement: "A[Broken",
    },
  ]);
  doc = breakEdit.doc;
  const breakWarnings = mermaidSyntaxWarnings(doc, touchedEditNodeIds(breakEdit.result));
  assert.equal(breakWarnings.length, 1);
  assert.equal(breakWarnings[0].node_id, validDiagramId);

  // Switching a plain code block with invalid mermaid content to language="mermaid" warns.
  const plainInsert = applyEdits(doc, [
    {
      op: "insert_markdown",
      markdown: "```text\nflowchart TD\n  C[Bad --> D\n```",
    },
  ]);
  doc = plainInsert.doc;
  assert.deepEqual(mermaidSyntaxWarnings(doc, touchedEditNodeIds(plainInsert.result)), []);
  const codeNodeId = plainInsert.result.edits[0].nodes[0];
  const relabelEdit = applyEdits(doc, [
    {
      op: "set_node",
      node_id: codeNodeId,
      match_text: "C[Bad --> D",
      attrs: { language: "mermaid" },
    },
  ]);
  doc = relabelEdit.doc;
  const relabelWarnings = mermaidSyntaxWarnings(doc, touchedEditNodeIds(relabelEdit.result));
  assert.equal(relabelWarnings.length, 1);
  assert.equal(relabelWarnings[0].node_id, codeNodeId);
});

test("caps warnings per write and ignores null or malformed documents", () => {
  const many = Array.from({ length: 20 }, () => "```mermaid\nnotADiagram\n```").join("\n\n");
  assert.equal(mermaidSyntaxWarnings(page(many)).length, 16);
  assert.deepEqual(mermaidSyntaxWarnings(null), []);
  assert.deepEqual(mermaidSyntaxWarnings({ title: "x", blocks: { bad: {} } }), []);
});
