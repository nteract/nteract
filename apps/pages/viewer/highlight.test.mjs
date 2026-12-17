import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { GardState, GardSelection } from "wordgard/state";
import { history, undo } from "wordgard/history";
import { Command, insertLineBreak, insertText, toggleMark } from "wordgard/command";
import { textPath, blockMarkdown } from "../model/richtext.ts";
import { richFromSource } from "../model/richtext-test-support.mjs";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import { projectComments } from "../model/comments.ts";
import { comment, newCommentsDoc } from "../model/comments-test-support.mjs";
import { schema, decode, Strong } from "./wordgard-model.ts";
import {
  createWordgardBinding,
  insertPlainLineBreak,
  wordgardCodeNewlines,
} from "./wordgard-binding.ts";
import {
  clearTextColor,
  selectionTextColor,
  setTextColor,
  clearHighlight,
  selectionHighlight,
  setHighlight,
  toggleHighlight,
} from "./highlight.ts";

function setup(markdown) {
  let doc = A.change(A.from({ blocks: { one: { markdown } } }), (d) => richFromSource(d, "one"));
  const observers = new Set();
  const replica = {
    get doc() {
      return doc;
    },
    change(fn) {
      const before = doc;
      doc = A.change(doc, fn);
      for (const observer of observers)
        observer({
          remote: false,
          patches: A.diff(doc, A.getHeads(before), A.getHeads(doc)),
          patchInfo: { before, after: doc },
        });
    },
    observeChange(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
  };
  const binding = createWordgardBinding(replica, "one");
  let state = GardState.create({
    doc: binding.current.doc,
    config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, history()],
  });
  const editor = {
    get state() {
      return state;
    },
    select(anchor, head = anchor) {
      state = state.update({ selection: GardSelection.Text.create({ anchor, head }) }).state;
    },
    dispatch(spec) {
      const tr = state.update({ ...spec, annotations: history.isolate.of(true) });
      binding.applyEditorTransaction(tr);
      state = tr.state;
      assert.ok(decode(A.spans(replica.doc, textPath("one"))).doc.eq(state.doc));
    },
  };
  // The paragraph's text and marks, after its own opening marker.
  const spans = () =>
    A.spans(replica.doc, textPath("one"))
      .slice(1)
      .map((span) => [span.value, span.marks ?? {}]);
  return { replica, binding, editor, spans };
}

test("the toolbar highlights, recolors and clears a selection in the native spans", () => {
  const { replica, binding, editor, spans } = setup("alpha **beta** gamma");
  const object = A.getObjectId(replica.doc.blocks.one, "richText");
  editor.select(1, 11);
  assert.equal(Command.dispatch(editor, setHighlight, "yellow"), true);
  assert.deepEqual(spans(), [
    ["alpha ", { highlight: "yellow" }],
    ["beta", { highlight: "yellow", strong: true }],
    [" gamma", {}],
  ]);
  assert.equal(selectionHighlight(editor.state).color, "yellow");
  editor.select(7, 11);
  Command.dispatch(editor, setHighlight, "#1F6FEB");
  assert.deepEqual(spans(), [
    ["alpha ", { highlight: "yellow" }],
    ["beta", { highlight: "#1f6feb", strong: true }],
    [" gamma", {}],
  ]);
  editor.select(1, 11);
  assert.equal(selectionHighlight(editor.state).color, null);
  assert.deepEqual(selectionHighlight(editor.state).colors.sort(), ["#1f6feb", "yellow"]);
  assert.equal(Command.dispatch(editor, clearHighlight), true);
  assert.deepEqual(spans(), [
    ["alpha ", {}],
    ["beta", { strong: true }],
    [" gamma", {}],
  ]);
  assert.equal(A.getObjectId(replica.doc.blocks.one, "richText"), object);
  assert.equal(blockMarkdown(replica.doc.blocks.one), "alpha **beta** gamma");
  editor.dispatch(undo({ state: editor.state }));
  assert.deepEqual(spans()[1], ["beta", { highlight: "#1f6feb", strong: true }]);
  binding.destroy();
});

test("typing at the end of a highlight continues it; the shortcut toggles", () => {
  const { binding, editor, spans } = setup("note");
  editor.select(1, 5);
  Command.dispatch(editor, toggleHighlight, "green");
  editor.select(5);
  Command.dispatch(editor, insertText, { from: 5, to: 5, insert: "s" });
  assert.deepEqual(spans(), [["notes", { highlight: "green" }]]);
  editor.select(1, 6);
  Command.dispatch(editor, toggleHighlight, "green");
  assert.deepEqual(spans(), [["notes", {}]]);
  binding.destroy();
});

test("a collapsed selection sets the highlight for the next typed text", () => {
  const { binding, editor, spans } = setup("ab");
  editor.select(2);
  Command.dispatch(editor, setHighlight, "pink");
  Command.dispatch(editor, insertText, { from: 2, to: 2, insert: "X" });
  assert.deepEqual(spans(), [
    ["a", {}],
    ["X", { highlight: "pink" }],
    ["b", {}],
  ]);
  binding.destroy();
});

function native(spans) {
  let doc = A.change(A.from({ blocks: { one: { markdown: "" } } }), (d) =>
    richFromSource(d, "one"),
  );
  return A.change(doc, (d) => A.updateSpans(d, textPath("one"), spans));
}
function editorFor(doc, id = "one") {
  const replica = {
    get doc() {
      return doc;
    },
    change(fn) {
      doc = A.change(doc, fn);
    },
    observeChange: () => () => {},
  };
  const binding = createWordgardBinding(replica, id);
  let state = GardState.create({
    doc: binding.current.doc,
    config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, history()],
  });
  const editor = {
    get state() {
      return state;
    },
    select(anchor, head = anchor) {
      state = state.update({ selection: GardSelection.Text.create({ anchor, head }) }).state;
    },
    dispatch(spec) {
      const tr = state.update(spec);
      binding.applyEditorTransaction(tr);
      state = tr.state;
      assert.ok(decode(A.spans(replica.doc, textPath(id))).doc.eq(state.doc));
    },
  };
  const spans = () =>
    A.spans(replica.doc, textPath(id))
      .filter((span) => span.type === "text")
      .map((span) => [span.value, span.marks ?? {}]);
  return { binding, editor, spans, replica };
}

test("typing at either edge of a foreign-marked run leaves the new text unmarked", () => {
  for (const [at, expected] of [
    [
      1,
      [
        ["X", {}],
        ["mid", { underline: true }],
      ],
    ],
    [
      4,
      [
        ["mid", { underline: true }],
        ["X", {}],
      ],
    ],
  ]) {
    const doc = native([{ type: "text", value: "mid", marks: { underline: true } }]);
    const { binding, editor, spans } = editorFor(doc);
    editor.select(at);
    Command.dispatch(editor, insertText, { from: at, to: at, insert: "X" });
    assert.deepEqual(spans(), expected, `typed at ${at}`);
    binding.destroy();
  }
});

test("code text stays unformatted through toolbar marks and structural edits", () => {
  const code = {
    type: "block",
    value: { type: "code-block", parents: [], attrs: { params: "" }, isEmbed: false },
  };
  const { binding, editor, spans } = editorFor(native([code, { type: "text", value: "one\ntwo" }]));
  const end = editor.state.doc.length - 1;
  editor.select(1, end);
  Command.dispatch(editor, setHighlight, "green");
  Command.dispatch(editor, toggleMark, Strong);
  assert.deepEqual(spans(), [["one\ntwo", {}]]);
  editor.select(end);
  Command.dispatch(editor, insertLineBreak);
  Command.dispatch(editor, insertText, { from: end + 1, to: end + 1, insert: "three" });
  assert.deepEqual(spans(), [["one\ntwo\nthree", {}]]);
  binding.destroy();
});

test("marks a writer left on code text are not decoded", () => {
  const code = {
    type: "block",
    value: { type: "code-block", parents: [], attrs: { params: "" }, isEmbed: false },
  };
  const { doc } = decode([
    code,
    { type: "text", value: "a\nb", marks: { highlight: "green", strong: true } },
  ]);
  assert.ok(doc.content[0].content.every((node) => !node.marks.length));
});

test("Shift+Enter inside bold prose inserts an unmarked break and keeps bold for typing", () => {
  const { binding, editor, spans } = editorFor(
    native([{ type: "text", value: "bold", marks: { strong: true } }]),
  );
  editor.select(3);
  assert.equal(Command.dispatch(editor, insertPlainLineBreak), true);
  const at = editor.state.selection.head;
  Command.dispatch(editor, insertText, { from: at, to: at, insert: "X" });
  assert.deepEqual(spans(), [
    ["bo", { strong: true }],
    ["Xld", { strong: true }],
  ]);
  binding.destroy();
});

test("unformatting code text keeps its Automerge characters, cursors and comments", () => {
  let page = A.from(createPageData({ pageId: "page_fixture", title: "Code" }));
  page = A.change(page, (d) => initializePage(d, "```\nalpha beta\ngamma\n```"));
  const id = orderedBlockIds(page)[0];
  const { comments } = comment(
    page,
    newCommentsDoc(),
    { action: "add", block_id: id, selected_text: "beta", body: "About beta" },
    { principal: "account:one", displayName: "Kyle", driver: "Browser" },
  );
  const path = textPath(id);
  const text = page.blocks[id].richText;
  const cursors = [...text].map((_, at) => A.getCursor(page, path, at));
  const { binding, editor, spans, replica } = editorFor(page, id);
  const end = editor.state.doc.length - 1;
  editor.select(1, end);
  Command.dispatch(editor, toggleMark, Strong);
  Command.dispatch(editor, setHighlight, "green");
  const after = replica.doc;
  assert.equal(after.blocks[id].richText, text);
  assert.deepEqual(
    spans().map(([, marks]) => marks),
    spans().map(() => ({})),
  );
  cursors.forEach((cursor, at) => {
    assert.equal(A.getCursorPosition(after, path, cursor), at, `cursor ${at}`);
    assert.equal(A.getCursor(after, path, at), cursor, `character ${at}`);
  });
  const [thread] = projectComments(after, comments);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "beta");
  binding.destroy();
});

// The #4573 class of bug: a formatting command that the binding turns into a
// text replacement creates new Automerge characters, so comments and cursors
// anchored there detach. Every formatting-only command must keep every one.
test("every formatting-only command keeps every Automerge cursor in prose and code", async () => {
  const { Emphasis, Code, PagesLink } = await import("./wordgard-model.ts");
  // Each command must actually dispatch. Recolor and clear start from a
  // highlighted selection, and the expected marks are checked afterwards.
  const dispatched = (editor, command, value) =>
    assert.equal(Command.dispatch(editor, command, value), true, "command dispatched");
  const commands = [
    ["bold", null, (editor) => dispatched(editor, toggleMark, Strong), "strong"],
    ["italic", null, (editor) => dispatched(editor, toggleMark, Emphasis), "em"],
    ["inline code", null, (editor) => dispatched(editor, toggleMark, Code), "code"],
    ["highlight", null, (editor) => dispatched(editor, setHighlight, "blue"), "highlight"],
    ["recolor", "green", (editor) => dispatched(editor, setHighlight, "#ff8800"), "highlight"],
    ["clear highlight", "green", (editor) => dispatched(editor, clearHighlight), null],
    [
      "link",
      null,
      (editor) => {
        const { from, to } = editor.state.selection.main ?? editor.state.selection;
        editor.dispatch({
          changes: { from, to, add: PagesLink.of({ href: "https://example.com", title: null }) },
        });
      },
      "link",
    ],
  ];
  for (const markdown of [
    "Plain **bold** and *em* with `code` here.",
    "```python\nx = 1\ny = 2\n```",
  ])
    for (const [name, seed, run, expectMark] of commands) {
      let page = A.from(createPageData({ pageId: "page_fixture", title: "Cursors" }));
      page = A.change(page, (d) => initializePage(d, markdown));
      const id = orderedBlockIds(page)[0];
      const path = textPath(id);
      const code = markdown.startsWith("```");
      // Seed a highlight over the prose so recolor and clear have work to do.
      if (seed && !code)
        page = A.change(page, (d) =>
          A.mark(
            d,
            path,
            { start: 1, end: d.blocks[id].richText.length, expand: "both" },
            "highlight",
            seed,
          ),
        );
      const text = page.blocks[id].richText;
      const cursors = [...text].map((_, at) => A.getCursor(page, path, at));
      const { binding, editor, replica } = editorFor(page, id);
      editor.select(1, editor.state.doc.length - 1);
      // In code, formatting commands are refused or stripped; only identity matters.
      if (code) {
        try {
          run(editor);
        } catch {}
      } else run(editor);
      const after = replica.doc;
      assert.equal(after.blocks[id].richText, text, `${name}: text`);
      cursors.forEach((cursor, at) =>
        assert.equal(
          A.getCursor(after, path, at),
          cursor,
          `${name} (${markdown.slice(0, 5)}): character ${at}`,
        ),
      );
      const marks = A.spans(after, path)
        .filter((span) => span.type === "text")
        .map((span) => span.marks ?? {});
      if (code)
        assert.ok(
          marks.every((m) => !Object.keys(m).length),
          `${name}: code stays unformatted`,
        );
      else if (expectMark === null)
        assert.ok(
          marks.every((m) => !m.highlight),
          `${name}: no highlight left`,
        );
      else
        assert.ok(
          marks.some((m) => m[expectMark]),
          `${name}: ${expectMark} applied`,
        );
      if (name === "recolor" && !code)
        assert.ok(
          marks.some((m) => m.highlight === "#ff8800"),
          "recolor: new color",
        );
      binding.destroy();
    }
});

test("the shortcut and overflow toggle highlight yellow when dispatched with no color", () => {
  const { binding, editor, spans } = setup("note this");
  editor.select(1, 5);
  // Command.dispatch passes null as the value when none is given.
  assert.equal(Command.dispatch(editor, toggleHighlight), true);
  assert.deepEqual(spans()[0], ["note", { highlight: "yellow" }]);
  assert.equal(Command.dispatch(editor, toggleHighlight), true);
  assert.deepEqual(spans()[0], ["note this", {}]);
  binding.destroy();
});

test("mixed text colors clear independently of bold and highlighting", () => {
  const { editor, spans } = setup("**+12%** -8%");
  editor.select(1, 9);
  Command.dispatch(editor, setHighlight, "yellow");
  Command.dispatch(editor, setTextColor, "green");
  editor.select(6, 9);
  Command.dispatch(editor, setTextColor, "red");
  assert.deepEqual(spans(), [
    ["+12%", { strong: true, highlight: "yellow", color: "green" }],
    [" ", { highlight: "yellow", color: "green" }],
    ["-8%", { highlight: "yellow", color: "red" }],
  ]);
  editor.select(1, 9);
  assert.deepEqual(selectionTextColor(editor.state), { color: null, colors: ["green", "red"] });
  Command.dispatch(editor, clearTextColor);
  assert.deepEqual(spans(), [
    ["+12%", { strong: true, highlight: "yellow" }],
    [" -8%", { highlight: "yellow" }],
  ]);
  Command.dispatch(editor, undo);
  assert.deepEqual(selectionTextColor(editor.state).colors, ["green", "red"]);
});

test("text color at a caret affects new typing until reset", () => {
  const { editor, spans } = setup("A");
  editor.select(2);
  Command.dispatch(editor, setTextColor, "green");
  Command.dispatch(editor, insertText, { from: 2, to: 2, insert: "+" });
  Command.dispatch(editor, clearTextColor);
  Command.dispatch(editor, insertText, { from: 3, to: 3, insert: "!" });
  assert.deepEqual(spans(), [
    ["A", {}],
    ["+", { color: "green" }],
    ["!", {}],
  ]);
});
