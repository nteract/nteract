import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { initializePage, createPageData, applyPageOperation, projectPage } from "./page.ts";
import { footnoteDefinitions, referencedFootnotes, noteBody } from "./footnotes.ts";
import { projectReadContent } from "./read-content.ts";
import { pageMarkdown } from "./markdown-export.ts";
import { FootnoteRef, noteKey } from "./footnote-ref.ts";
import { decode, encode } from "./wordgard-doc.ts";
import { textPath } from "./richtext-format.ts";
import { parseAgentMarkdown } from "./markdown-import.ts";
import { definableNoteIds } from "./markdown-tokenizer.ts";

function page() {
  return A.change(A.from(createPageData({ pageId: crypto.randomUUID(), title: "Results" })), (d) =>
    initializePage(d, "# Results\n\nWarm cache.", "main"),
  );
}
function edit(doc, operations) {
  return A.change(A.clone(doc), (draft) =>
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } }),
  );
}
function append(doc, id, section, markdown) {
  return edit(doc, [
    { op: "set_footnote", note_id: id, markdown },
    { op: "insert_markdown", markdown: "# " + section + "\n\nSee result.[^" + id + "]" },
  ]);
}

test("first notes on offline replicas merge on an existing Page and retain their own marked bodies", () => {
  const doc = page(),
    a = crypto.randomUUID(),
    b = crypto.randomUUID();
  const left = append(doc, a, "First", "Read [timings](https://example.org).");
  const right = append(doc, b, "Last", "Three runs.");
  const merged = A.merge(left, right);
  assert.deepEqual(new Set(referencedFootnotes(merged)), new Set([a, b]));
  assert.equal(
    projectReadContent(merged, { section: "First" }).footnotes[0].markdown,
    "Read [timings](https://example.org).",
  );
  assert.equal(projectReadContent(merged, { section: "Last" }).footnotes[0].note_id, b);
  assert.match(pageMarkdown(projectPage(merged)), /\]: Three runs\./);
  const spans = A.spans(merged, textPath("main"));
  const tree = decode(spans).doc;
  assert.equal(FootnoteRef.spec.selectable, true);
  assert.equal(
    encode(tree).filter((s) => s.type === "block" && String(s.value.type) === "footnote-ref")
      .length,
    2,
  );
});

test("deleting a section leaves the earlier note and preserves an offline edit to the removed note", () => {
  const a = crypto.randomUUID(),
    b = crypto.randomUUID();
  const doc = append(append(page(), a, "First", "A."), b, "Last", "B.");
  const ids = projectReadContent(doc, { section: "Last" }).blocks[0].nodes;
  const deleted = edit(doc, [{ op: "delete_node", node_id: ids[0], through_node_id: ids.at(-1) }]);
  const peer = edit(doc, [{ op: "set_footnote", note_id: b, markdown: "B revised." }]);
  const merged = A.merge(deleted, peer);
  assert.deepEqual(referencedFootnotes(merged), [a]);
  assert.equal(noteBody(merged, b).richText, "B revised.");
  const restored = edit(merged, [{ op: "insert_markdown", markdown: "See again.[^" + b + "]" }]);
  assert.equal(footnoteDefinitions(restored, [b])[0].markdown, "B revised.");
});

test("escaped references and code stay literal; repeated references share one definition", () => {
  const id = crypto.randomUUID(),
    ref = "[^" + id + "]";
  const doc = edit(page(), [
    { op: "set_footnote", note_id: id, markdown: "One." },
    { op: "insert_markdown", markdown: "# Examples\n\n\\" + ref + " and `" + ref + "`." },
  ]);
  assert.deepEqual(referencedFootnotes(doc), []);
  const twice = edit(doc, [{ op: "insert_markdown", markdown: ref + " then " + ref }]);
  assert.deepEqual(projectReadContent(twice, {}).footnotes, [{ note_id: id, markdown: "One." }]);
});

test("ordinary Markdown notes import, export and re-import with their stable IDs", () => {
  const markdown = "Time.[^timing] Again.[^timing]\n\n[^timing]: Read the [method](/method).";
  const doc = edit(page(), [{ op: "insert_markdown", markdown }]);
  const [id] = referencedFootnotes(doc);
  assert.ok(id);
  assert.deepEqual(projectReadContent(doc, {}).footnotes, [
    { note_id: id, markdown: "Read the [method](/method)." },
  ]);
  const copy = A.change(A.from(createPageData({ pageId: crypto.randomUUID() })), (d) =>
    initializePage(d, pageMarkdown(projectPage(doc))),
  );
  assert.deepEqual(referencedFootnotes(copy), [id]);
  assert.deepEqual(projectReadContent(copy, {}).footnotes, projectReadContent(doc, {}).footnotes);
});

test("changing only a note body appears in the agent change feed", async () => {
  const { projectReadChanges } = await import("./read-changes.ts");
  const id = crypto.randomUUID(),
    base = append(page(), id, "First", "Initial.");
  const after = edit(base, [{ op: "set_footnote", note_id: id, markdown: "Revised." }]);
  assert.deepEqual(projectReadChanges(after, { since_heads: A.getHeads(base) }).changes, [
    { scope: "footnote", change: "updated", note_id: id, markdown: "Revised." },
  ]);
  const writer = { principal: "editor" };
  const delta = projectReadChanges(after, { since_heads: A.getHeads(base) }, undefined, {
    writerOf: () => writer,
  });
  assert.deepEqual(delta.writers, [writer]);
  assert.deepEqual(delta.changes[0].written_by, [0]);
});

test("a replaced note body compares against the referenced text at the baseline", async () => {
  const { projectReadChanges } = await import("./read-changes.ts");
  const id = crypto.randomUUID();
  const base = append(page(), id, "First", "Initial.");
  const after = A.change(base, (draft) => {
    draft[noteKey(id)].richText = "Revised.";
  });
  assert.deepEqual(projectReadChanges(after, { since_heads: A.getHeads(base) }).changes, [
    { scope: "footnote", change: "updated", note_id: id, markdown: "Revised." },
  ]);
});

test("decoded line breaks cannot split a footnote on Markdown export", () => {
  assert.throws(
    () => edit(page(), [{ op: "insert_markdown", markdown: "Time.[^a]\n\n[^a]: one&#10;two" }]),
    /one line/,
  );
});

test("definableNoteIds names every note a parse of the Markdown gives a body to", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  /** The note ids a parse of `source` defines under labels `source` holds. A
   * label of the writer's own gets an id the source can't hold. */
  const parsed = (source) => {
    const ids = [];
    parseAgentMarkdown(source, { defineFootnote: (note) => ids.push(note) });
    return ids.filter((note) => source.includes(note));
  };
  for (const [source, defined] of [
    [`Text.[^${id}]\n\n[^${id}]: Body.`, [id]],
    [`   [^${id}]: Indented three columns.`, [id]],
    [`[^${id}]:\tAfter a tab.`, [id]],
    [`[^${id}]: One.\r\n[^${other}]: Two.`, [id, other]],
    ["Text.[^mine]\n\n[^mine]: Under the writer's own label.", []],
    [`A reference alone.[^${id}]`, []],
    [`> [^${id}]: In a quote.`, []],
    [`- [^${id}]: In a list item.`, []],
  ]) {
    assert.deepEqual(definableNoteIds(source), defined, source);
    assert.deepEqual(parsed(source), defined, source);
  }
  // It reads each line alone, so it also names a note on a line the parse
  // keeps as text.
  for (const source of [
    `    [^${id}]: Indented code.`,
    "```\n[^" + id + "]: Fenced code.\n```",
    `A paragraph\n[^${id}]: runs on.`,
  ]) {
    assert.deepEqual(definableNoteIds(source), [id], source);
    assert.deepEqual(parsed(source), [], source);
  }
});
