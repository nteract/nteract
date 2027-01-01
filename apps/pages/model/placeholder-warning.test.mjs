import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { nodeAddresses } from "./addresses.ts";
import { touchedEditNodeIds } from "./mermaid-warning.ts";
import {
  applyPageOperation,
  createPageData,
  initializePage,
  projectPage,
  validateNodeInsertion,
} from "./page.ts";
import { placeholderTextWarnings } from "./placeholder-warning.ts";

const page = (markdown) =>
  A.change(A.from(createPageData({ pageId: "p1", title: "Report" })), (draft) =>
    initializePage(draft, markdown),
  );
const edit = (doc, operations) => {
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
};
const ids = (doc) => Object.keys(doc.blocks).flatMap((key) => nodeAddresses(doc, key));

test("a read's view or dataframe line written as Markdown is named, escaped or not", () => {
  const doc = page(
    "Intro\n\n[View: release-cadence]\n\n\\[View: period-picker\\]\n\n[Dataframe: Runs; source: runs @ 3]",
  );
  const warnings = placeholderTextWarnings(doc);
  assert.deepEqual(
    warnings.map(({ code, node_id, text }) => [code, node_id, text]),
    [
      ["placeholder_text", ids(doc)[1], "[View: release-cadence]"],
      ["placeholder_text", ids(doc)[2], "[View: period-picker]"],
      ["placeholder_text", ids(doc)[3], "[Dataframe: Runs; source: runs @ 3]"],
    ],
  );
  assert.match(warnings[0].suggested_action, /set_view first/);
  assert.match(warnings[2].suggested_action, /"type":"dataframe"/);
});

const suggested = ({ suggested_action }) =>
  suggested_action
    .match(/\{"op".*\}(?=\. )/)[0]
    .split(" and then ")
    .map((json) => JSON.parse(json));

test("the suggested operations put the view where the text was", () => {
  const doc = page("Intro\n\n[View: daily]\n\nAfter");
  const fixed = edit(doc, suggested(placeholderTextWarnings(doc)[0]));
  const [block] = projectPage(fixed.doc).blocks;
  assert.equal(block.markdown, "Intro\n\n\\[View: daily\\]\n\nAfter");
  assert.deepEqual(placeholderTextWarnings(fixed.doc), [], "a placed view is not text");
});

test("a dataframe's suggestion keeps its source, pin and title, and is accepted", () => {
  const doc = page("[Dataframe: Runs; source: runs @ 3]\n\n[Dataframe: Table; source: scores]");
  const [pinned, untitled] = placeholderTextWarnings(doc).map((warning) => suggested(warning)[0]);
  assert.deepEqual(pinned.attrs, { binding: { source_id: "runs", revision: "3" }, title: "Runs" });
  assert.deepEqual(untitled.attrs, { binding: { source_id: "scores" } });
  for (const operation of [pinned, untitled]) validateNodeInsertion(operation);
});

test("replacing nodes with a placeholder line is caught", () => {
  const start = page("Old text");
  const { doc, result } = edit(start, [
    { op: "replace_nodes", node_id: ids(start)[0], markdown: "[View: daily]" },
  ]);
  assert.equal(placeholderTextWarnings(doc, touchedEditNodeIds(result)).length, 1);
});

test("prose, code and malformed ids are left alone", () => {
  const doc = page(
    [
      "See [View: daily] below.",
      "`[View: daily]`",
      "```\n[View: daily]\n```",
      "[View: Not An Id]",
      "[View: constructor]",
      "[Dataframe: Notes; source: https://example.com/a.csv]",
      "[Dataframe: Q1; source: UPPER]",
      "[Dataframe: Runs\u0007Q1; source: runs]",
      "[Dataframe: A] and [Dataframe: B; source: runs]",
      "[View: daily](https://example.com)",
      "- [View: daily]",
    ].join("\n\n"),
  );
  assert.deepEqual(placeholderTextWarnings(doc), []);
  assert.deepEqual(placeholderTextWarnings(null), []);
});

test("an edit is warned about its own lines only, and at most 16", () => {
  const start = page("[View: old]");
  const { doc, result } = edit(start, [{ op: "insert_markdown", markdown: "[View: new]" }]);
  assert.deepEqual(
    placeholderTextWarnings(doc, touchedEditNodeIds(result)).map(({ text }) => text),
    ["[View: new]"],
  );
  assert.deepEqual(placeholderTextWarnings(doc, new Set()), []);
  const many = page(Array.from({ length: 20 }, (_, i) => `[View: v${i}]`).join("\n\n"));
  assert.equal(placeholderTextWarnings(many).length, 16);
});
