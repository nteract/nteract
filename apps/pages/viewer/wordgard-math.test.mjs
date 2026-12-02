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
globalThis.DOMRect ??= class DOMRect {
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.left = x;
    this.top = y;
    this.right = x + width;
    this.bottom = y + height;
  }
  toJSON() {
    return { ...this };
  }
};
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
const { GardSelection, GardState, Transaction } = await import("wordgard/state");
const { Command, deleteUnit, enter, insertText } = await import("wordgard/command");
const { Leaf } = await import("wordgard/doc");
const { schema, decode, Paragraph } = await import("./wordgard-model.ts");
const { DisplayMath, DisplayMathLegacy, InlineMath, displayMathSource } =
  await import("../model/math-nodes.ts");
const {
  activeInlineMathTarget,
  closeMathEditor,
  collapseDisplayMath,
  commitMathEditor,
  deleteMathEditorNode,
  editingDisplayMath,
  mathEditorField,
  mathInputRule,
  mathShapes,
  openDisplayMath,
  openMathEditor,
  preloadKatex,
  tripleDollarInputRule,
  updateMathDraft,
  wordgardMathEditing,
} = await import("./wordgard-math.ts");
const { lineDisplayMathFence } = await import("./wordgard-shortcuts.ts");
const { codeBrackets } = await import("./wordgard-code-brackets.ts");
const { exitBlock } = await import("./wordgard-leave-block.ts");
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MathPopover } = await import("./MathPopover.tsx");

function createMathEditor({ readOnly = false, legacyDisplay = false, spans: customSpans } = {}) {
  const spans = customSpans ?? [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    { type: "text", value: "Area " },
    {
      type: "block",
      value: { type: "inline-math", parents: [], attrs: { tex: "x^2" }, isEmbed: true },
    },
    { type: "text", value: "." },
    ...(legacyDisplay
      ? [
          {
            type: "block",
            value: {
              type: "display-math",
              parents: [],
              attrs: { tex: "\\frac{1}{2}" },
              isEmbed: false,
            },
          },
        ]
      : [
          {
            type: "block",
            value: { type: "display-math", parents: [], attrs: {}, isEmbed: false },
          },
          { type: "text", value: "\\frac{1}{2}" },
        ]),
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    { type: "text", value: "After" },
  ];
  const state = GardState.create({
    doc: decode(spans).doc,
    config: [
      ...schema.elements.map((e) => GardState.schemaElement.of(e)),
      ...mathShapes,
      tripleDollarInputRule,
      mathInputRule,
      ...wordgardMathEditing(),
      lineDisplayMathFence,
      ...codeBrackets,
      ...(readOnly ? [GardState.readOnly.of(true)] : []),
    ],
  });
  const editor = new Wordgard({ state, parent: document.body });
  editor.flush();
  return editor;
}

function findDisplayBlock(doc) {
  let found = null;
  doc.iterate((node, pos) => {
    if (node.isPlot && node.type === DisplayMath.type) {
      found = { pos, node, tex: displayMathSource(node) };
      return false;
    }
    return undefined;
  });
  return found;
}

function findInlineMath(doc) {
  let found = null;
  doc.iterate((node, pos) => {
    if (node.isLeaf && node.type === InlineMath) {
      found = { pos, tex: String(node.param) };
      return false;
    }
    return undefined;
  });
  return found;
}

test("display math opens realtime textblock with live multiline preview and collapses on Done or move-out", async () => {
  await preloadKatex();
  const editor = createMathEditor();
  try {
    const displayTrigger = editor.dom.querySelector('.pages-equation-display [role="button"]');
    assert.ok(displayTrigger, "collapsed display trigger rendered");
    assert.equal(displayTrigger.getAttribute("aria-label"), "Edit equation: \\frac{1}{2}");

    displayTrigger.click();
    editor.flush();

    assert.equal(document.querySelector("dialog"), null);
    assert.ok(
      editor.dom.querySelector(".pages-equation-live-preview"),
      "live preview header mounted",
    );
    assert.ok(
      editor.dom.querySelector("pre.pages-equation-source"),
      "editable Wordgard pre mounted",
    );
    assert.ok(editor.dom.querySelector(".pages-equation-live-bar"), "footer bar mounted");

    // Edit directly in the Wordgard DisplayMath textblock with bare `\\` multiline.
    const info = findDisplayBlock(editor.state.doc);
    editor.dispatch({
      changes: {
        from: info.pos + 1,
        to: info.pos + 1 + info.node.contentLength,
        insert: [Leaf.text("x = 2 \\\\"), Leaf.text("\n"), Leaf.text("d = 32")],
      },
    });
    editor.flush();

    const previewMath = editor.dom.querySelector(".pages-equation-live-preview mtable");
    assert.ok(previewMath, "bare top-level \\\\ renders as multiline mtable in MathML");
    assert.equal(editor.dom.querySelectorAll(".pages-equation-live-preview mtr").length, 2);

    // Clicking Done collapses back to the quiet rendered equation.
    const doneBtn = editor.dom.querySelector(
      ".pages-equation-live-bar .pages-equation-btn-primary",
    );
    assert.ok(doneBtn);
    doneBtn.click();
    editor.flush();

    assert.equal(editor.state.field(editingDisplayMath).size, 0);
    assert.equal(editor.dom.querySelector(".pages-equation-live-preview"), null);
    assert.ok(editor.dom.querySelector(".pages-equation-display mtable"));
  } finally {
    editor.dom.remove();
  }
});

test("remote peer edits inside an open DisplayMath textblock merge live without remounting preview", async () => {
  await preloadKatex();
  const editor = createMathEditor();
  try {
    const info = findDisplayBlock(editor.state.doc);
    openDisplayMath(editor, info.pos);
    editor.flush();

    const previewBefore = editor.dom.querySelector(".pages-equation-live-preview");
    assert.ok(previewBefore);

    // Simulate a remote peer appending ` + 1` inside the open DisplayMath textblock.
    editor.dispatch({
      changes: { from: info.pos + 1 + info.node.contentLength, insert: [Leaf.text(" + 1")] },
      annotations: Transaction.remote.of(true),
    });
    editor.flush();

    assert.equal(
      editor.dom.querySelector(".pages-equation-live-preview"),
      previewBefore,
      "preview widget stays mounted across remote edits",
    );
    assert.equal(findDisplayBlock(editor.state.doc).tex, "\\frac{1}{2} + 1");
    assert.equal(
      editor.dom.querySelector(".pages-equation-live-preview annotation")?.textContent,
      "\\frac{1}{2} + 1",
    );
  } finally {
    editor.dom.remove();
  }
});

test("remote selection inside a collapsed DisplayMath block clamps to block edge", () => {
  const editor = createMathEditor();
  try {
    const info = findDisplayBlock(editor.state.doc);
    editor.dispatch({
      selection: GardSelection.cursor(info.pos + 2),
      annotations: Transaction.remote.of(true),
    });
    editor.flush();

    assert.equal(
      editor.state.field(editingDisplayMath).size,
      0,
      "remote cursor does not open block",
    );
    assert.ok(
      editor.state.selection.head === info.pos ||
        editor.state.selection.head === info.pos + info.node.length,
      "remote selection clamps to visible block boundary",
    );
  } finally {
    editor.dom.remove();
  }
});

test("opening a legacy display-math leaf does not mutate the doc; committing an edit upgrades it to a textblock", () => {
  const editor = createMathEditor({ legacyDisplay: true });
  try {
    const docBefore = editor.state.doc;
    const trigger = editor.dom.querySelector('.pages-equation-display [role="button"]');
    assert.ok(trigger);
    trigger.click();
    editor.flush();

    // Opening leaves the document unchanged so two peers inspecting it never duplicate it.
    assert.equal(editor.state.doc, docBefore, "opening a legacy leaf writes nothing");
    const active = editor.state.field(mathEditorField);
    assert.equal(active.name, "editing");
    assert.equal(active.display, true);
    assert.equal(active.draft, "\\frac{1}{2}");

    // Closing without changes leaves the legacy leaf intact.
    closeMathEditor(editor);
    editor.flush();
    assert.equal(editor.state.doc, docBefore);

    // Committing an actual edit promotes it atomically to a realtime DisplayMath textblock.
    trigger.click();
    editor.flush();
    updateMathDraft(editor, "\\frac{3}{4}");
    assert.equal(commitMathEditor(editor), true);
    editor.flush();

    const upgraded = findDisplayBlock(editor.state.doc);
    assert.ok(upgraded, "edited legacy leaf promoted to DisplayMath textblock");
    assert.equal(upgraded.tex, "\\frac{3}{4}");
    let legacyCount = 0;
    editor.state.doc.iterate((node) => {
      if (node.type === DisplayMathLegacy) legacyCount++;
    });
    assert.equal(legacyCount, 0);
  } finally {
    editor.dom.remove();
  }
});

test("$$$ input rule and $$ + Enter open an empty DisplayMath textblock, and Backspace reverts it", () => {
  const spans = [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
  ];
  const editor = createMathEditor({ spans });
  try {
    // Type `$$$` via insertText so InputRules run.
    for (const ch of "$$$") {
      Command.dispatch(editor, insertText, {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        insert: ch,
        userEvent: "input.type",
      });
    }
    editor.flush();

    const opened = findDisplayBlock(editor.state.doc);
    assert.ok(opened, "$$$ created a DisplayMath textblock");
    assert.equal(opened.tex, "");
    assert.ok(editor.dom.querySelector("pre.pages-equation-source"));

    // Backspace on the empty DisplayMath block turns it back into a Paragraph.
    Command.dispatch(editor, deleteUnit, "backward");
    editor.flush();
    assert.equal(findDisplayBlock(editor.state.doc), null);
    assert.equal(editor.state.doc.content[0].type, Paragraph.type);

    // Type `$$` and press Enter.
    for (const ch of "$$") {
      Command.dispatch(editor, insertText, {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        insert: ch,
        userEvent: "input.type",
      });
    }
    Command.dispatch(editor, enter);
    editor.flush();

    const fromEnter = findDisplayBlock(editor.state.doc);
    assert.ok(fromEnter, "$$ + Enter created a DisplayMath textblock");
    assert.equal(fromEnter.tex, "");

    // Typing `{` inside DisplayMath auto-closes `}` while `'` stays a prime (no quote pairing).
    Command.dispatch(editor, insertText, {
      from: editor.state.selection.from,
      to: editor.state.selection.to,
      insert: "{",
      userEvent: "input.type",
    });
    editor.flush();
    assert.equal(findDisplayBlock(editor.state.doc).tex, "{}");

    Command.dispatch(editor, insertText, {
      from: editor.state.selection.from,
      to: editor.state.selection.to,
      insert: "'",
      userEvent: "input.type",
    });
    editor.flush();
    assert.equal(findDisplayBlock(editor.state.doc).tex, "{'}");

    // Mod+Enter (exitBlock) leaves the block and collapses it.
    const exit = exitBlock(editor);
    assert.ok(exit);
    editor.dispatch(exit);
    editor.flush();
    assert.equal(editor.state.field(editingDisplayMath).size, 0);
  } finally {
    editor.dom.remove();
  }
});

test("single-line $$x = 2$$ creates a collapsed DisplayMath textblock with caret after it", () => {
  const spans = [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
  ];
  const editor = createMathEditor({ spans });
  try {
    for (const ch of "$$x = 2$$") {
      Command.dispatch(editor, insertText, {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        insert: ch,
        userEvent: "input.type",
      });
    }
    editor.flush();

    const created = findDisplayBlock(editor.state.doc);
    assert.ok(created);
    assert.equal(created.tex, "x = 2");
    assert.equal(editor.state.field(editingDisplayMath).size, 0, "renders collapsed immediately");
    assert.ok(editor.dom.querySelector('.pages-equation-display [role="button"]'));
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

    closeMathEditor(editor);
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findInlineMath(editor.state.doc).tex, "x^2");

    const info = findInlineMath(editor.state.doc);
    openMathEditor(editor, info.pos);
    updateMathDraft(editor, "x^4");
    assert.equal(commitMathEditor(editor), true);
    editor.flush();
    assert.equal(findInlineMath(editor.state.doc).tex, "x^4");

    // Backspace on empty inline deletes it cleanly.
    const nextInfo = findInlineMath(editor.state.doc);
    openMathEditor(editor, nextInfo.pos);
    updateMathDraft(editor, "");
    assert.equal(deleteMathEditorNode(editor), true);
    editor.flush();
    assert.equal(findInlineMath(editor.state.doc), null);
  } finally {
    editor.dom.remove();
  }
});

test("deleting the first of two adjacent identical inline equations never targets its neighbor", () => {
  const spans = [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    {
      type: "block",
      value: { type: "inline-math", parents: ["paragraph"], attrs: { tex: "a" }, isEmbed: true },
    },
    {
      type: "block",
      value: { type: "inline-math", parents: ["paragraph"], attrs: { tex: "a" }, isEmbed: true },
    },
  ];
  const editor = createMathEditor({ spans });
  try {
    const first = findInlineMath(editor.state.doc);
    openMathEditor(editor, first.pos);
    editor.flush();

    updateMathDraft(editor, "mine");
    editor.flush();

    editor.dispatch({ changes: { from: first.pos, to: first.pos + 1, insert: [] } });
    editor.flush();

    const active = editor.state.field(mathEditorField);
    assert.equal(active.name, "conflict");
    assert.equal(active.pos, null);
    assert.equal(active.draft, "mine");
    assert.equal(commitMathEditor(editor, { forceOverwrite: true }), false);
    assert.equal(findInlineMath(editor.state.doc).tex, "a");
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

test("readOnly equations expose no edit buttons and render collapsed", () => {
  const editor = createMathEditor({ readOnly: true });
  try {
    assert.equal(editor.dom.querySelector('.pages-equation [role="button"]'), null);
    assert.equal(editor.dom.querySelector(".pages-equation-edit"), null);
    assert.equal(editor.dom.querySelector(".pages-equation-live-preview"), null);
    assert.ok(editor.dom.querySelector(".pages-equation-copy"));
    assert.ok(collapseDisplayMath);
  } finally {
    editor.dom.remove();
  }
});
