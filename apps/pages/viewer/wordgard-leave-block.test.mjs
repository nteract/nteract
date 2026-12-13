import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { Leaf } from "wordgard/doc";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { Command } from "wordgard/command";
import { history, undo } from "wordgard/history";
import { codeBlock } from "wordgard/schema";
import { tables } from "wordgard/table";
import { textPath, blockMarkdown, validateRich } from "../model/richtext.ts";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import {
  schema,
  decode,
  CodeBlock,
  CodeBlockLanguage,
  PagesDataframe,
  Paragraph,
} from "./wordgard-model.ts";
import { createWordgardBinding, wordgardCodeNewlines } from "./wordgard-binding.ts";
import {
  adjacentBlockEditor,
  atContinuation,
  continueAtEnd,
  exitBlock,
  finalBlock,
  leaveFinalBlock,
  stepAcrossBlock,
} from "./wordgard-leave-block.ts";
import { registerEditor } from "./editor-focus.ts";
import { writingContinuation } from "./writing-continuation.ts";
import { MAX_FLOW_BLOCK_LENGTH } from "../model/richtext-format.ts";

function fixture(markdown) {
  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Leave block" }));
  doc = A.change(doc, (d) => initializePage(d, markdown));
  const id = orderedBlockIds(doc)[0];
  const path = textPath(id);
  let changes = 0;
  const replica = {
    get doc() {
      return doc;
    },
    change(fn) {
      const before = A.getHeads(doc).join();
      doc = A.change(doc, fn);
      if (A.getHeads(doc).join() !== before) changes++;
    },
    observeChange: () => () => {},
  };
  const binding = createWordgardBinding(replica, id);
  let state = GardState.create({
    doc: binding.current.doc,
    config: [
      GardState.schemaElement.of(schema.elements),
      codeBlock(),
      tables({ cellContent: "inline", cellSpanning: false }),
      wordgardCodeNewlines,
      history(),
    ],
  });
  const editor = {
    // Vertical motion needs layout; tests say where ArrowDown would land.
    nextLine: null,
    moveVertically(start) {
      this.lastStart = start;
      return this.nextLine === null ? null : GardSelection.cursor(this.nextLine);
    },
    get state() {
      return state;
    },
    dispatch(spec) {
      for (const tr of Transaction.append(state.update(spec))) {
        binding.applyEditorTransaction(tr);
        state = tr.state;
      }
      assert.ok(decode(A.spans(doc, path)).doc.eq(state.doc), "editor and native agree");
      validateRich(doc.blocks[id]);
    },
    select(anchor, head = anchor) {
      this.dispatch({ selection: GardSelection.Text.create({ anchor, head }) });
    },
    type(text) {
      for (const character of text) {
        const { from, to } = state.selection;
        this.dispatch({
          changes: { from, to, insert: [Leaf.text(character, state.sel.activeMarks)] },
          selection: { anchor: from + character.length },
          userEvent: "input.type",
        });
      }
    },
    run(command) {
      return Command.dispatch(this, command);
    },
  };
  return {
    editor,
    session: Object.assign(replica, { alive: true, canWrite: true }),
    id,
    markdown: () => blockMarkdown(doc.blocks[id]),
    types: () => state.doc.content.map((node) => node.type.name),
    changes: () => changes,
  };
}

/** The last text position inside the final node. */
const finalEnd = (doc) => doc.length - 2;
const image = "![Diagram](https://example.invalid/diagram.png)";

test("opening a Page that ends in a code block, table or image writes nothing", () => {
  for (const markdown of [
    "```js\nlet x = 1\n```",
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
    `Caption ${image}`,
  ]) {
    const f = fixture(markdown);
    assert.ok(finalBlock(f.editor.state.doc), markdown);
    assert.equal(f.changes(), 0, markdown);
  }
  // Escaped HTML is literal text in a paragraph, like prose.
  for (const markdown of ["Just prose", "\\<div>literal markup\\</div>"])
    assert.equal(finalBlock(fixture(markdown).editor.state.doc), null, markdown);
});

test("ArrowDown on the last line of a final code block, table or image adds a paragraph", () => {
  for (const [markdown, expected] of [
    ["Intro\n\n```js\nlet x = 1\n```", "Intro\n\n```js\nlet x = 1\n```\n\nAfter"],
    ["| a | b |\n| --- | --- |\n| 1 | 2 |", "| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter"],
    [`Caption ${image}`, `Caption ${image}\n\nAfter`],
  ]) {
    const f = fixture(markdown);
    f.editor.select(finalEnd(f.editor.state.doc));
    assert.equal(f.editor.run(leaveFinalBlock), true, markdown);
    assert.equal(f.types().at(-1), Paragraph.type.name, markdown);
    assert.equal(f.editor.state.selection.head, f.editor.state.doc.length - 1, markdown);
    f.editor.type("After");
    assert.equal(f.markdown(), expected);
    // The new line is an ordinary edit: one undo takes the text, the next the line.
    f.editor.run(undo);
    f.editor.run(undo);
    assert.equal(f.markdown(), markdown);
  }
});

test("ArrowDown moves as usual when there is another line, or outside the final node", () => {
  const code = fixture("```js\nlet x = 1\nlet y = 2\n```");
  code.editor.select(3);
  code.editor.nextLine = 14;
  assert.equal(code.editor.run(leaveFinalBlock), false);
  code.editor.nextLine = null;
  code.editor.select(3, 5);
  assert.equal(code.editor.run(leaveFinalBlock), false, "a range selection keeps its default");

  const middle = fixture("```js\nlet x = 1\n```\n\nAfter");
  middle.editor.select(3);
  assert.equal(middle.editor.run(leaveFinalBlock), false);

  const prose = fixture("Just prose");
  prose.editor.select(3);
  assert.equal(prose.editor.run(leaveFinalBlock), false);
  assert.equal(prose.changes(), 0);
});

test("ArrowDown from a selected image adds a paragraph only when nothing is below it", () => {
  // Several images in one final paragraph, wrapped across lines.
  const f = fixture(`${image} ${image} ${image}`);
  const doc = f.editor.state.doc;
  const firstImage = 1;
  f.editor.dispatch({
    selection: GardSelection.node(firstImage, doc.content[0].content[0]),
  });
  assert.ok(f.editor.state.selection instanceof GardSelection.Node);
  // Layout puts a later image on the next line: ArrowDown moves there.
  f.editor.nextLine = doc.length - 2;
  assert.equal(f.editor.run(leaveFinalBlock), false);
  assert.equal(f.changes(), 0);
  // On the last line, nothing is below inside the block: add a paragraph.
  f.editor.nextLine = null;
  assert.equal(f.editor.run(leaveFinalBlock), true);
  assert.equal(f.types().at(-1), Paragraph.type.name);
  assert.equal(f.editor.state.doc.content.length, 2);
});

test("ArrowDown from the added line doesn't add another", () => {
  const f = fixture("```js\nlet x = 1\n```");
  f.editor.select(finalEnd(f.editor.state.doc));
  f.editor.run(leaveFinalBlock);
  const after = f.changes();
  assert.equal(f.editor.run(leaveFinalBlock), false);
  assert.equal(f.changes(), after);
});

test("Mod-Enter leaves a code block for the next empty line or a new paragraph", () => {
  const final = fixture("```js\nlet x = 1\n```");
  final.editor.select(3);
  assert.equal(final.editor.run(exitBlock), true);
  final.editor.type("Out");
  assert.equal(final.markdown(), "```js\nlet x = 1\n```\n\nOut");

  const middle = fixture("```js\nlet x = 1\n```\n\nAfter");
  middle.editor.select(3);
  assert.equal(middle.editor.run(exitBlock), true);
  middle.editor.type("Between");
  assert.equal(middle.markdown(), "```js\nlet x = 1\n```\n\nBetween\n\nAfter");

  // A code block already followed by an empty line moves there and writes nothing.
  const empty = fixture("```js\nlet x = 1\n```");
  empty.editor.select(3);
  empty.editor.run(exitBlock);
  const written = empty.changes();
  empty.editor.select(3);
  assert.equal(empty.editor.run(exitBlock), true);
  assert.equal(empty.editor.state.selection.head, empty.editor.state.doc.length - 1);
  assert.equal(empty.changes(), written);

  const table = fixture("| a | b |\n| --- | --- |\n| 1 | 2 |");
  table.editor.select(5);
  assert.equal(table.editor.run(exitBlock), true);
  assert.equal(table.types().at(-1), Paragraph.type.name);

  const prose = fixture("Just prose");
  prose.editor.select(3);
  assert.equal(prose.editor.run(exitBlock), false);
});

test("a real empty paragraph after a final code block survives a language change", () => {
  const f = fixture("Intro\n\n```js\nlet x = 1\n```");
  f.editor.select(finalEnd(f.editor.state.doc));
  f.editor.run(leaveFinalBlock);
  assert.deepEqual(f.types(), [Paragraph.type.name, CodeBlock.type.name, Paragraph.type.name]);
  const code = f.editor.state.doc.content[0].length;
  const block = f.editor.state.doc.content[1];
  f.editor.dispatch({
    changes: [
      { from: code, remove: CodeBlockLanguage.isInSet(block.tag.marks) },
      { from: code, add: CodeBlockLanguage.of("python") },
    ],
  });
  assert.deepEqual(f.types(), [Paragraph.type.name, CodeBlock.type.name, Paragraph.type.name]);
  assert.equal(f.editor.state.doc.content[1].mark(CodeBlockLanguage), "python");
  // The caret stays on the empty line, and typing there writes after the code.
  f.editor.type("Still here");
  assert.equal(f.markdown(), "Intro\n\n```python\nlet x = 1\n```\n\nStill here");
});

test("a Page block that ends in a dataframe offers a line below it", () => {
  const src = `/api/pages/33333333-3333-4333-8333-333333333333/assets/${"a".repeat(64)}`;
  const doc = schema.doc([
    Paragraph.create([Leaf.text("Intro")]),
    PagesDataframe.of({ src, media_type: "application/vnd.apache.parquet", title: "Usage" }),
  ]);
  assert.equal(finalBlock(doc)?.node.type, PagesDataframe);
});

test("continueAtEnd adds an empty paragraph at the block's end, with the caret in it", () => {
  for (const markdown of ["Just prose", "```js\nlet x = 1\n```", `Caption ${image}`, "- a\n- b"]) {
    const f = fixture(markdown);
    f.editor.select(0);
    f.editor.dispatch(continueAtEnd(f.editor.state));
    assert.equal(f.types().at(-1), Paragraph.type.name, markdown);
    assert.equal(f.editor.state.doc.content.at(-1).content.length, 0, markdown);
    assert.ok(atContinuation(f.editor.state), markdown);
    assert.equal(f.changes(), 1, markdown);
    // Again: the paragraph is there, so only the caret moves.
    f.editor.select(0);
    f.editor.dispatch(continueAtEnd(f.editor.state));
    assert.ok(atContinuation(f.editor.state), markdown);
    assert.equal(f.changes(), 1, markdown);
    f.editor.type("After");
    assert.equal(f.markdown(), `${markdown}\n\nAfter`);
    // An ordinary edit: one undo takes the text, the next the line.
    f.editor.run(undo);
    f.editor.run(undo);
    assert.equal(f.markdown(), markdown);
  }
});

test("continueAtEnd writes nothing in a blank block or a read-only editor", () => {
  const blank = fixture("");
  blank.editor.dispatch(continueAtEnd(blank.editor.state, { blank: true }));
  assert.ok(atContinuation(blank.editor.state));
  assert.equal(blank.changes(), 0);
  const readOnly = GardState.create({
    doc: fixture("Prose").editor.state.doc,
    config: [GardState.schemaElement.of(schema.elements), GardState.readOnly.of(true)],
  });
  assert.equal(continueAtEnd(readOnly), false);
});

test("Continue writing dispatches in the last block's editor and leaves its caret there", () => {
  const f = fixture("Intro\n\n```js\nlet x = 1\n```");
  f.editor.select(1);
  assert.equal(writingContinuation(f.session, { editorOf: () => f.editor }), f.id);
  assert.ok(atContinuation(f.editor.state));
  assert.equal(f.changes(), 1);
  assert.equal(writingContinuation(f.session, { editorOf: () => f.editor }), f.id);
  assert.equal(f.changes(), 1);
  f.editor.type("After");
  assert.equal(f.markdown(), "Intro\n\n```js\nlet x = 1\n```\n\nAfter");
});

test("Continue writing in a mounted editor reuses a trailing empty paragraph at MAX_FLOW_BLOCK_LENGTH and splits when adding past it", () => {
  const boundary = fixture("a".repeat(MAX_FLOW_BLOCK_LENGTH - 2));
  boundary.editor.select(1);
  assert.equal(
    writingContinuation(boundary.session, { editorOf: () => boundary.editor }),
    boundary.id,
  );
  assert.equal(boundary.session.doc.blocks[boundary.id].richText.length, MAX_FLOW_BLOCK_LENGTH);
  assert.ok(atContinuation(boundary.editor.state));
  const headsAfterFirst = A.getHeads(boundary.session.doc);
  boundary.editor.select(1);
  assert.equal(
    writingContinuation(boundary.session, { editorOf: () => boundary.editor }),
    boundary.id,
  );
  assert.ok(atContinuation(boundary.editor.state));
  assert.deepEqual(orderedBlockIds(boundary.session.doc), [boundary.id]);
  assert.deepEqual(A.getHeads(boundary.session.doc), headsAfterFirst);
  assert.equal(boundary.changes(), 1);

  const over = fixture("x".repeat(MAX_FLOW_BLOCK_LENGTH));
  over.editor.select(1);
  const next = writingContinuation(over.session, { editorOf: () => over.editor });
  assert.ok(next && next !== over.id);
  assert.deepEqual(orderedBlockIds(over.session.doc), [over.id, next]);
});

test("stepAcrossBlock crosses internal block edges on arrow keys and stays inside when motion remains", () => {
  const first = fixture("First paragraph");
  const second = fixture("Second paragraph");
  let focused = null;
  first.editor.focus = () => {
    focused = "first";
  };
  second.editor.focus = () => {
    focused = "second";
  };
  const fromFirst = (step) => (step > 0 ? second.editor : null);
  const fromSecond = (step) => (step < 0 ? first.editor : null);

  // Mid-paragraph horizontal arrows stay inside the current block.
  first.editor.select(3);
  assert.equal(stepAcrossBlock(first.editor, "right", fromFirst), false);
  assert.equal(focused, null);

  // Non-empty selection never crosses.
  first.editor.select(1, first.editor.state.doc.length - 1);
  assert.equal(stepAcrossBlock(first.editor, "right", fromFirst), false);
  assert.equal(stepAcrossBlock(first.editor, "down", fromFirst), false);

  // At end of first block, ArrowRight crosses to start of second block.
  first.editor.select(first.editor.state.doc.length - 1);
  assert.equal(stepAcrossBlock(first.editor, "right", fromFirst), true);
  assert.equal(focused, "second");
  assert.equal(second.editor.state.selection.head, 1);

  // At start of second block, ArrowLeft crosses back to end of first block.
  focused = null;
  assert.equal(stepAcrossBlock(second.editor, "left", fromSecond), true);
  assert.equal(focused, "first");
  assert.equal(first.editor.state.selection.head, first.editor.state.doc.length - 1);

  // Vertical motion with another line inside the block stays inside.
  focused = null;
  first.editor.nextLine = 5;
  first.editor.select(2);
  assert.equal(stepAcrossBlock(first.editor, "down", fromFirst), false);
  assert.equal(focused, null);

  // Vertical motion at the bottom line crosses to the next block, and at the
  // top line of the next block crosses back to the end of the previous block.
  first.editor.nextLine = null;
  assert.equal(stepAcrossBlock(first.editor, "down", fromFirst), true);
  assert.equal(focused, "second");
  assert.equal(second.editor.state.selection.head, 1);

  focused = null;
  second.editor.nextLine = null;
  assert.equal(stepAcrossBlock(second.editor, "up", fromSecond), true);
  assert.equal(focused, "first");
  assert.equal(first.editor.state.selection.head, first.editor.state.doc.length - 1);

  // Composing never crosses.
  focused = null;
  first.editor.composing = true;
  assert.equal(stepAcrossBlock(first.editor, "right", fromFirst), false);
  assert.equal(focused, null);
  first.editor.composing = false;

  // ArrowDown on a final code block crosses to the next block when one exists,
  // and falls back to leaveFinalBlock when there is no next block.
  const code = fixture("```js\nlet x = 1\n```");
  code.editor.nextLine = null;
  code.editor.select(code.editor.state.doc.length - 1);
  focused = null;
  assert.equal(stepAcrossBlock(code.editor, "down", fromFirst), true);
  assert.equal(focused, "second");
  assert.equal(code.changes(), 0, "crossing to the next block writes nothing");
  assert.equal(
    stepAcrossBlock(code.editor, "down", () => null),
    false,
  );
  assert.ok(leaveFinalBlock(code.editor), "true final block still appends a line");
});

test("adjacentBlockEditor skips notice blocks and non-focusable read-only blocks", () => {
  const makeSection = (id, { withContent = true } = {}) => {
    const content = withContent ? { tagName: "WG-CONTENT", tabIndex: -1 } : null;
    const section = {
      id,
      nextElementSibling: null,
      previousElementSibling: null,
      matches: (sel) => sel === ".page-block[data-block-id]",
      querySelector: (sel) => (sel === "wg-content" ? content : null),
    };
    if (content) content.closest = (sel) => (sel === ".page-block[data-block-id]" ? section : null);
    return { section, content };
  };
  const s1 = makeSection("b1");
  const notice = makeSection("b-err", { withContent: false });
  const ro = makeSection("b-ro");
  const s2 = makeSection("b2");
  const list = [s1.section, notice.section, ro.section, s2.section];
  for (let i = 0; i < list.length; i++) {
    list[i].previousElementSibling = list[i - 1] ?? null;
    list[i].nextElementSibling = list[i + 1] ?? null;
  }
  const e1 = { contentDOM: s1.content, state: { readOnly: false } };
  const eRo = { contentDOM: ro.content, state: { readOnly: true } };
  const e2 = { contentDOM: s2.content, state: { readOnly: false } };
  const cleanups = [registerEditor(e1), registerEditor(eRo), registerEditor(e2)];
  try {
    assert.equal(adjacentBlockEditor(s1.content, 1), e2);
    assert.equal(adjacentBlockEditor(s2.content, -1), e1);
    assert.equal(adjacentBlockEditor(s1.content, -1), null);
    assert.equal(adjacentBlockEditor(s2.content, 1), null);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
});
