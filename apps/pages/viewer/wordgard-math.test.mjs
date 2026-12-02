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
globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};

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
  preloadKatex,
  updateMathDraft,
  wordgardMathEditing,
} = await import("./wordgard-math.ts");
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MathPopover } = await import("./MathPopover.tsx");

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

test("deleting the first of two adjacent identical display equations never targets its neighbor", () => {
  const spans = [
    {
      type: "block",
      value: { type: "display-math", parents: [], attrs: { tex: "a" }, isEmbed: false },
    },
    {
      type: "block",
      value: { type: "display-math", parents: [], attrs: { tex: "a" }, isEmbed: false },
    },
  ];
  const state = GardState.create({
    doc: decode(spans).doc,
    config: [
      ...schema.elements.map((e) => GardState.schemaElement.of(e)),
      ...mathShapes,
      ...wordgardMathEditing(),
    ],
  });
  const editor = new Wordgard({ state, parent: document.body });
  editor.flush();
  try {
    const first = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, first.pos, { display: true });
    editor.flush();

    updateMathDraft(editor, "mine");
    editor.flush();

    // Peer deletes the first display equation while the second (`a`) slides into its offset.
    editor.dispatch({ changes: { from: first.pos, to: first.pos + 1, insert: [] } });
    editor.flush();

    const active = editor.state.field(mathEditorField);
    assert.equal(active.name, "conflict");
    assert.equal(active.pos, null, "deleted equation has no commit target");
    assert.equal(active.draft, "mine", "local draft stays available to copy");

    // Neither normal commit nor overwrite can touch the surviving neighbor.
    assert.equal(commitMathEditor(editor, { forceOverwrite: true }), false);
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "a");
  } finally {
    editor.dom.remove();
  }
});

test("Ctrl+Enter and Cmd+Enter do not silently overwrite a display conflict", () => {
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();

    const textarea = editor.dom.querySelector(".pages-equation-card textarea");
    textarea.value = "mine";
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();

    // Peer edits the same equation to `peer`.
    editor.dispatch({
      changes: {
        from: displayInfo.pos,
        to: displayInfo.pos + 1,
        insert: [DisplayMath.of("peer")],
      },
    });
    editor.flush();

    const currentTextarea = editor.dom.querySelector(".pages-equation-card textarea");
    currentTextarea.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
    currentTextarea.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
    );
    editor.flush();

    assert.equal(editor.state.field(mathEditorField).name, "conflict");
    assert.equal(findMathPos(editor.state.doc, DisplayMath).tex, "peer");
  } finally {
    editor.dom.remove();
  }
});

test("clicking outside keeps a display equation open when LaTeX has a KaTeX parse error", async () => {
  await preloadKatex();
  const editor = createMathEditor();
  try {
    const displayInfo = findMathPos(editor.state.doc, DisplayMath);
    openMathEditor(editor, displayInfo.pos, { display: true });
    editor.flush();

    const textarea = editor.dom.querySelector(".pages-equation-card textarea");
    textarea.value = "\\frac{";
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();

    const outside = document.createElement("p");
    document.body.append(outside);
    try {
      outside.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
      editor.flush();

      const active = editor.state.field(mathEditorField);
      assert.equal(active.name, "editing", "card stays open on click-away with parse error");
      assert.ok(active.error, "KaTeX parse error is surfaced");
      assert.equal(document.activeElement, textarea, "textarea keeps focus so Escape/edits work");
      assert.equal(
        findMathPos(editor.state.doc, DisplayMath).tex,
        "\\frac{1}{2}",
        "incomplete LaTeX is not saved on click-away",
      );

      // Escape still closes the card when focus has moved to one of its buttons.
      const cancelBtn = editor.dom.querySelector(".pages-equation-card .pages-equation-btn");
      assert.ok(cancelBtn);
      cancelBtn.focus();
      cancelBtn.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      editor.flush();
      assert.equal(editor.state.field(mathEditorField).name, "idle");
    } finally {
      outside.remove();
    }
  } finally {
    editor.dom.remove();
  }
});

test("MathPopover ignores IME composition keys and reserves forceOverwrite for the Overwrite button", () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const commits = [];
  const cancels = [];

  try {
    const baseState = {
      name: "editing",
      session: 1,
      pos: 5,
      originalTex: "x^2",
      draft: "\\text{日本}",
      display: false,
      entrySide: "end",
      error: null,
      remoteTex: null,
    };

    act(() => {
      root.render(
        React.createElement(MathPopover, {
          state: baseState,
          getAnchorRect: () => ({
            top: 40,
            bottom: 60,
            left: 40,
            right: 80,
            width: 40,
            height: 20,
            x: 40,
            y: 40,
            toJSON: () => ({}),
          }),
          onDraftChange: () => null,
          onCommit: (opts) => {
            commits.push(opts);
            return true;
          },
          onDelete: () => {},
          onCancel: (focus) => cancels.push(focus),
        }),
      );
    });

    const input = document.body.querySelector(".math-popover-input");
    assert.ok(input);

    // IME Enter and Escape must not submit or cancel.
    act(() => {
      input.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
        }),
      );
      input.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
        }),
      );
    });
    assert.equal(commits.length, 0);
    assert.equal(cancels.length, 0);

    // Switch popover into conflict state: Enter must NOT pass forceOverwrite: true.
    act(() => {
      root.render(
        React.createElement(MathPopover, {
          state: { ...baseState, name: "conflict", remoteTex: "peer" },
          getAnchorRect: () => ({
            top: 40,
            bottom: 60,
            left: 40,
            right: 80,
            width: 40,
            height: 20,
            x: 40,
            y: 40,
            toJSON: () => ({}),
          }),
          onDraftChange: () => null,
          onCommit: (opts) => {
            commits.push(opts);
            return true;
          },
          onDelete: () => {},
          onCancel: (focus) => cancels.push(focus),
        }),
      );
    });

    act(() => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].forceOverwrite, false);

    // Explicitly clicking the Overwrite button passes forceOverwrite: true.
    const overwriteBtn = document.body.querySelector(".math-popover .pages-equation-btn-primary");
    assert.equal(overwriteBtn.textContent, "Overwrite");
    act(() => {
      overwriteBtn.click();
    });
    assert.equal(commits.length, 2);
    assert.equal(commits[1].forceOverwrite, true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
