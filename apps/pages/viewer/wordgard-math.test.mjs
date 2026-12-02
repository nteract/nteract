import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "Text",
  "Range",
  "Selection",
  "DocumentFragment",
  "ShadowRoot",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "customElements",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "InputEvent",
  "FocusEvent",
  "MouseEvent",
  "PointerEvent",
]) {
  if (dom.window[name]) globalThis[name] ??= dom.window[name];
}
globalThis.PointerEvent ??= dom.window.MouseEvent;

const emptyRect = () => ({
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
  width: 0,
  height: 0,
  x: 0,
  y: 0,
});
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = emptyRect;
dom.window.document.elementFromPoint = () => null;

const { Wordgard } = await import("wordgard/editor");
const { GardState } = await import("wordgard/state");
const { Leaf } = await import("wordgard/doc");
const { schema, decode } = await import("./wordgard-model.ts");
const { DisplayMath, InlineMath } = await import("../model/math-nodes.ts");
const {
  activeInlineMathTarget,
  closeMathEditor,
  commitMathEditor,
  deleteMathEditorNode,
  mathEditorField,
  mathShapes,
  openMathEditor,
  updateMathDraft,
  wordgardMathEditing,
} = await import("./wordgard-math.ts");

function createMathEditor({ readOnly = false } = {}) {
  const spans = [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    { type: "text", value: "Area " },
    {
      type: "block",
      value: { type: "inline-math", parents: [], attrs: { tex: "x^2" }, isEmbed: true },
    },
    { type: "text", value: "." },
    {
      type: "block",
      value: { type: "display-math", parents: [], attrs: { tex: "\\frac{1}{2}" }, isEmbed: false },
    },
  ];
  const state = GardState.create({
    doc: decode(spans).doc,
    config: [
      ...schema.elements.map((e) => GardState.schemaElement.of(e)),
      ...mathShapes,
      ...wordgardMathEditing(),
      ...(readOnly ? [GardState.readOnly.of(true)] : []),
    ],
  });
  const editor = new Wordgard({ state, parent: document.body });
  editor.flush();
  return editor;
}

function findMathPos(doc, type) {
  let found = null;
  doc.iterate((node, pos) => {
    if (node.isLeaf && node.type === type) {
      found = { pos, tex: String(node.param) };
      return false;
    }
    return undefined;
  });
  return found;
}

test("display math opens an in-place card, edits live, and commits via Done or Mod-Enter", () => {
  const editor = createMathEditor();
  try {
    const displayTrigger = editor.dom.querySelector('.pages-equation-display [role="button"]');
    assert.ok(displayTrigger, "display trigger rendered");
    assert.equal(displayTrigger.getAttribute("aria-label"), "Edit equation: \\frac{1}{2}");

    displayTrigger.click();
    editor.flush();

    assert.equal(document.querySelector("dialog"), null, "no modal dialog is opened");
    const card = editor.dom.querySelector(".pages-equation-card");
    assert.ok(card, "in-place display card mounts");
    const textarea = card.querySelector("textarea");
    assert.ok(textarea);
    assert.equal(textarea.value, "\\frac{1}{2}");

    textarea.value = "\\frac{2}{3}";
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();

    assert.equal(editor.state.field(mathEditorField).draft, "\\frac{2}{3}");

    // Mod-Enter commits the edit and collapses the card.
    textarea.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
    );
    editor.flush();

    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(editor.dom.querySelector(".pages-equation-card"), null);
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "\\frac{2}{3}");
  } finally {
    editor.dom.remove();
  }
});

test("peer edit elsewhere keeps the mounted display textarea intact and remaps commit pos", () => {
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();

    const textareaBefore = editor.dom.querySelector(".pages-equation-card textarea");
    assert.ok(textareaBefore);

    textareaBefore.value = "a^2 + b^2 = c^2";
    textareaBefore.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();

    // Simulate a remote peer inserting text before the display equation.
    editor.dispatch({ changes: { from: 1, insert: [Leaf.text("Prefix text ")] } });
    editor.flush();

    const textareaAfter = editor.dom.querySelector(".pages-equation-card textarea");
    assert.equal(textareaAfter, textareaBefore, "textarea DOM node is not remounted");
    assert.equal(textareaAfter.value, "a^2 + b^2 = c^2");
    assert.equal(editor.state.field(mathEditorField).name, "editing");
    assert.equal(
      editor.state.field(mathEditorField).pos,
      findMathPos(editor.state.doc, DisplayMath).pos,
    );

    assert.equal(commitMathEditor(editor), true);
    editor.flush();
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "a^2 + b^2 = c^2");
  } finally {
    editor.dom.remove();
  }
});

test("peer edit to the same display equation enters conflict without wiping local draft", () => {
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();

    const textarea = editor.dom.querySelector(".pages-equation-card textarea");
    textarea.value = "y = mx + b";
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();

    // Peer overwrites the same display equation.
    editor.dispatch({
      changes: {
        from: displayInfo.pos,
        to: displayInfo.pos + 1,
        insert: [DisplayMath.of("E = mc^2")],
      },
    });
    editor.flush();

    const state = editor.state.field(mathEditorField);
    assert.equal(state.name, "conflict");
    const currentTextarea = editor.dom.querySelector(".pages-equation-card textarea");
    assert.ok(currentTextarea);
    assert.equal(currentTextarea.value, "y = mx + b");
    assert.ok(editor.dom.querySelector(".pages-equation-card.is-conflict"));

    // Implicit commit refuses to silently overwrite peer's edit.
    assert.equal(commitMathEditor(editor, { allowEmptyRevert: true }), false);
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "E = mc^2");

    // Clicking Overwrite commits local draft explicitly.
    const overwriteBtn = editor.dom.querySelector(".pages-equation-btn-primary");
    assert.equal(overwriteBtn.textContent, "Overwrite");
    overwriteBtn.click();
    editor.flush();

    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "y = mx + b");
  } finally {
    editor.dom.remove();
  }
});

test("inline math mounts active preview target, updates draft live, and commits or cancels", () => {
  const editor = createMathEditor();
  try {
    const inlineTrigger = editor.dom.querySelector(
      '.pages-equation-inline [role="button"][aria-label="Edit equation: x^2"]',
    );
    assert.ok(inlineTrigger);
    inlineTrigger.click();
    editor.flush();

    const state = editor.state.field(mathEditorField);
    assert.equal(state.name, "editing");
    assert.equal(state.display, false);
    const target = activeInlineMathTarget(editor);
    assert.ok(target, "inline active preview target is registered");

    updateMathDraft(editor, "x^3");
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).draft, "x^3");
    assert.equal(target.previewEl.dataset.tex, "x^3");

    // Cancel discards draft.
    closeMathEditor(editor);
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findMathPos(editor.state.doc, InlineMath).tex, "x^2");

    // Reopen, edit, and commit.
    const info = findMathPos(editor.state.doc, InlineMath);
    openMathEditor(editor, info.pos, { display: false });
    updateMathDraft(editor, "x^4");
    assert.equal(commitMathEditor(editor), true);
    editor.flush();
    assert.equal(findMathPos(editor.state.doc, InlineMath).tex, "x^4");
  } finally {
    editor.dom.remove();
  }
});

test("switching directly from display card to inline math commits the display edit first", () => {
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();
    updateMathDraft(editor, "\\pi r^2");

    const inlineInfo = findMathPos(editor.state.doc, InlineMath);
    assert.equal(openMathEditor(editor, inlineInfo.pos, { display: false }), true);
    editor.flush();

    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "\\pi r^2");
    const active = editor.state.field(mathEditorField);
    assert.equal(active.name, "editing");
    assert.equal(active.display, false);
    assert.equal(active.originalTex, "x^2");
  } finally {
    editor.dom.remove();
  }
});

test("Backspace on an empty equation deletes the math node cleanly", () => {
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();

    updateMathDraft(editor, "");
    assert.equal(deleteMathEditorNode(editor), true);
    editor.flush();

    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findMathPos(editor.state.doc, DisplayMath), null);
  } finally {
    editor.dom.remove();
  }
});

test("readOnly equations expose no edit buttons", () => {
  const editor = createMathEditor({ readOnly: true });
  try {
    assert.equal(editor.dom.querySelector('.pages-equation [role="button"]'), null);
    assert.equal(editor.dom.querySelector(".pages-equation-edit"), null);
    assert.ok(editor.dom.querySelector(".pages-equation-copy"));
  } finally {
    editor.dom.remove();
  }
});
