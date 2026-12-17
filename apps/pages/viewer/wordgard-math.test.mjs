import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
// A desktop screen: the preview floats by its equation (phone-sheet.ts).
globalThis.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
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
dom.window.Range.prototype.getClientRects = () => [emptyRect()];
dom.window.Range.prototype.getBoundingClientRect = emptyRect;
dom.window.document.elementFromPoint = () => null;

const { Wordgard } = await import("wordgard/editor");
const { GardSelection, GardState, Transaction } = await import("wordgard/state");
const { Command, deleteUnit, enter, insertText } = await import("wordgard/command");
const { Leaf } = await import("wordgard/doc");
const { schema, decode, Paragraph } = await import("./wordgard-model.ts");
const { DisplayMath, InlineMath, displayMathSource } = await import("../model/math-nodes.ts");
const {
  activeInlineMathTarget,
  closeMathEditor,
  collapseDisplayMath,
  commitMathEditor,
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

function createMathEditor({ readOnly = false, spans: customSpans } = {}) {
  const spans = customSpans ?? [
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    { type: "text", value: "Area " },
    {
      type: "block",
      value: { type: "inline-math", parents: [], attrs: { tex: "x^2" }, isEmbed: true },
    },
    { type: "text", value: "." },
    {
      type: "block",
      value: { type: "display-math", parents: [], attrs: {}, isEmbed: false },
    },
    { type: "text", value: "\\frac{1}{2}" },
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

test("inline math reveals $<input>$ in prose flow, supports ArrowLeft/ArrowRight handoff, Enter, Escape, and Backspace delete", async () => {
  await preloadKatex();
  const editor = createMathEditor();
  try {
    const info = findInlineMath(editor.state.doc);

    // ArrowRight from immediately before InlineMath opens at entrySide "start" (caret 0).
    editor.dispatch({ selection: GardSelection.cursor(info.pos) });
    editor.flush();
    editor.contentDOM.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    editor.flush();

    let state = editor.state.field(mathEditorField);
    assert.equal(state.name, "editing");
    assert.equal(state.entrySide, "start");
    const target = activeInlineMathTarget(editor);
    assert.ok(target, "inline reveal input is mounted");
    assert.equal(target.inputEl.value, "x^2");
    assert.equal(target.inputEl.selectionStart, 0);

    // ArrowLeft at index 0 commits/closes and steps back out BEFORE the equation (`info.pos`).
    target.inputEl.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(editor.state.selection.head, info.pos);

    // ArrowLeft from immediately after InlineMath opens at entrySide "end" (caret at end).
    editor.dispatch({ selection: GardSelection.cursor(info.pos + 1) });
    editor.flush();
    editor.contentDOM.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    editor.flush();

    state = editor.state.field(mathEditorField);
    assert.equal(state.name, "editing");
    assert.equal(state.entrySide, "end");
    const endTarget = activeInlineMathTarget(editor);
    assert.ok(endTarget);
    assert.equal(endTarget.inputEl.selectionStart, 3);

    // Edit in the inline input and step out with ArrowRight at end to commit.
    endTarget.inputEl.value = "x^3";
    endTarget.inputEl.setSelectionRange(3, 3);
    endTarget.inputEl.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).draft, "x^3");

    endTarget.inputEl.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findInlineMath(editor.state.doc).tex, "x^3");
    assert.equal(editor.state.selection.head, info.pos + 1);

    // IME composing Enter and Escape inside the inline reveal input do not commit or cancel.
    openMathEditor(editor, info.pos);
    editor.flush();
    const imeInput = activeInlineMathTarget(editor).inputEl;
    imeInput.value = "x^4";
    imeInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    imeInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    imeInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
    );
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "editing");
    assert.equal(findInlineMath(editor.state.doc).tex, "x^3");

    // Plain Escape discards draft and closes cleanly.
    imeInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "idle");
    assert.equal(findInlineMath(editor.state.doc).tex, "x^3");

    // Enter during conflict never silently overwrites peer's edit.
    openMathEditor(editor, info.pos);
    editor.flush();
    const conflictInput = activeInlineMathTarget(editor).inputEl;
    conflictInput.value = "mine";
    conflictInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    editor.dispatch({
      changes: { from: info.pos, to: info.pos + 1, insert: [InlineMath.of("peer")] },
    });
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "conflict");
    activeInlineMathTarget(editor).inputEl.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    editor.flush();
    assert.equal(editor.state.field(mathEditorField).name, "conflict");
    assert.equal(findInlineMath(editor.state.doc).tex, "peer");
    closeMathEditor(editor);
    editor.flush();

    // Backspace on an empty inline reveal input deletes the node cleanly.
    openMathEditor(editor, info.pos);
    editor.flush();
    const delInput = activeInlineMathTarget(editor).inputEl;
    delInput.value = "";
    delInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    delInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true }),
    );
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

test("MathPopover renders floating live preview pill and reserves forceOverwrite for the Overwrite button", async () => {
  await preloadKatex();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const commits = [];
  const cancels = [];
  let refocused = 0;

  try {
    const baseState = {
      name: "editing",
      session: 1,
      pos: 5,
      originalTex: "x^2",
      draft: "\\frac{1}{2}",
      entrySide: "end",
      error: null,
      remoteTex: null,
    };

    const anchorRect = () => ({
      top: 120,
      bottom: 140,
      left: 80,
      right: 140,
      width: 60,
      height: 20,
      x: 80,
      y: 120,
      toJSON: () => ({}),
    });

    act(() => {
      root.render(
        React.createElement(MathPopover, {
          state: baseState,
          getAnchorRect: anchorRect,
          onCommit: (opts) => {
            commits.push(opts);
            return false;
          },
          onCancel: (focus) => cancels.push(focus),
          onRefocus: () => {
            refocused++;
          },
        }),
      );
    });

    const pill = document.body.querySelector(".math-preview-pill");
    assert.ok(pill, "floating preview pill mounts");
    assert.ok(pill.querySelector("mfrac"), "KaTeX MathML preview renders live inside pill");

    // Outside click when commit is rejected refocuses the inline input and suppresses the paired click.
    let leakedClicks = 0;
    const onHostClick = () => {
      leakedClicks++;
    };
    host.addEventListener("click", onHostClick);
    try {
      act(() => {
        host.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
        host.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      });
    } finally {
      host.removeEventListener("click", onHostClick);
    }
    assert.equal(commits.length, 1);
    assert.equal(commits[0].rejectSyntaxError, true);
    assert.equal(refocused, 1);
    assert.equal(leakedClicks, 0, "paired click is suppressed after rejected click-away");

    // Conflict state exposes Discard and Overwrite buttons; Overwrite passes forceOverwrite: true.
    act(() => {
      root.render(
        React.createElement(MathPopover, {
          state: { ...baseState, name: "conflict", remoteTex: "peer" },
          getAnchorRect: anchorRect,
          onCommit: (opts) => {
            commits.push(opts);
            return true;
          },
          onCancel: (focus) => cancels.push(focus),
          onRefocus: () => {},
        }),
      );
    });

    const overwriteBtn = document.body.querySelector(
      ".math-preview-pill .pages-equation-btn-primary",
    );
    assert.equal(overwriteBtn.textContent, "Overwrite");
    act(() => {
      overwriteBtn.click();
    });
    assert.equal(commits.length, 2);
    assert.equal(commits[1].forceOverwrite, true);

    // Deleted-node conflict shows read-only copyable input and Close button.
    act(() => {
      root.render(
        React.createElement(MathPopover, {
          state: { ...baseState, name: "conflict", pos: null, remoteTex: null },
          getAnchorRect: () => null,
          onCommit: () => false,
          onCancel: (focus) => cancels.push(focus),
          onRefocus: () => {},
        }),
      );
    });
    const copyInput = document.body.querySelector(".math-preview-pill-copy");
    assert.ok(copyInput);
    assert.equal(copyInput.value, "\\frac{1}{2}");
    assert.equal(
      document.body.querySelector(".math-preview-pill .pages-equation-btn-primary"),
      null,
    );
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

test("clicking an inline equation after a display-math block opens without point-order errors", () => {
  const editor = createMathEditor({
    spans: [
      {
        type: "block",
        value: { type: "display-math", parents: [], attrs: {}, isEmbed: false },
      },
      { type: "text", value: "\\text{Composite}_i = 0.55\\,C_i" },
      { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
      { type: "text", value: "Three weaknesses in " },
      {
        type: "block",
        value: {
          type: "inline-math",
          parents: [],
          attrs: { tex: "\\text{Composite}_i" },
          isEmbed: true,
        },
      },
      { type: "text", value: " matter." },
    ],
  });
  try {
    const inlineTrigger = editor.dom.querySelector('.pages-equation-inline [role="button"]');
    assert.ok(inlineTrigger, "inline trigger rendered after display math");

    inlineTrigger.click();
    editor.flush();

    const input = editor.dom.querySelector("input.pages-equation-reveal-input");
    assert.ok(input, "inline reveal input mounted after display math");
    assert.equal(input.value, "\\text{Composite}_i");

    updateMathDraft(editor, "\\text{Composite}^{(2)}_i");
    assert.equal(commitMathEditor(editor, { returnFocus: true }), true);
    editor.flush();

    const updated = findInlineMath(editor.state.doc);
    assert.equal(updated?.tex, "\\text{Composite}^{(2)}_i");
  } finally {
    editor.dom.remove();
  }
});

test("math text runs inherit sans-serif body typography while preserving math fonts and explicit variants", async () => {
  await preloadKatex();
  const displayTex =
    "\\text{Net LCFF Local Revenue} > \\text{Gross LCFF Entitlement} - \\text{Categorical Minimum State Aid}";
  const inlineTex =
    "\\text{cost} = x^2 + \\texttt{id} + \\textbf{bold} + \\textit{ital} + \\textrm{roman} + \\mathrm{rm}";

  const editor = createMathEditor({
    spans: [
      {
        type: "block",
        value: { type: "display-math", parents: [], attrs: {}, isEmbed: false },
      },
      { type: "text", value: displayTex },
      { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
      { type: "text", value: "Inline " },
      {
        type: "block",
        value: { type: "inline-math", parents: [], attrs: { tex: inlineTex }, isEmbed: true },
      },
      { type: "text", value: " prose." },
    ],
  });

  // Parse top-level `selector { declarations }` blocks from wordgard.css so
  // assertions test real selector matching against rendered nodes instead of
  // depending on exact CSS formatting or whitespace.
  function parseTopLevelRules(source) {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [];
    let i = 0;
    while (i < stripped.length) {
      while (i < stripped.length && /\s/.test(stripped[i])) i++;
      if (i >= stripped.length) break;
      const open = stripped.indexOf("{", i);
      if (open === -1) break;
      const header = stripped.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < stripped.length && depth > 0) {
        if (stripped[j] === "{") depth++;
        else if (stripped[j] === "}") depth--;
        j++;
      }
      const body = stripped.slice(open + 1, j - 1);
      i = j;
      if (header.startsWith("@")) continue;
      const decls = new Map();
      for (const part of body.split(";")) {
        const colon = part.indexOf(":");
        if (colon === -1) continue;
        const prop = part.slice(0, colon).trim().toLowerCase();
        const val = part
          .slice(colon + 1)
          .replace(/\s+/g, " ")
          .trim();
        if (prop && val) decls.set(prop, val);
      }
      rules.push({ selector: header.replace(/\s+/g, " "), decls });
    }
    return rules;
  }

  function matchedProp(rules, el, prop) {
    let value;
    for (const rule of rules) {
      if (!rule.decls.has(prop)) continue;
      let matched = false;
      try {
        matched = el.matches(rule.selector);
      } catch {
        // Ignore unrelated rules using selectors JSDOM's matcher doesn't support.
      }
      if (matched) value = rule.decls.get(prop);
    }
    return value;
  }

  try {
    const rules = parseTopLevelRules(
      readFileSync(new URL("./wordgard.css", import.meta.url), "utf8"),
    );

    const displayMtexts = [...editor.dom.querySelectorAll(".pages-equation-display mtext")];
    assert.equal(displayMtexts.length, 3);
    for (const el of displayMtexts) {
      assert.match(matchedProp(rules, el, "font-family") ?? "", /--font-sans.*Inter/);
    }
    const displayOps = [...editor.dom.querySelectorAll(".pages-equation-display mo")];
    assert.equal(displayOps.length, 2);
    for (const op of displayOps) assert.equal(matchedProp(rules, op, "font-family"), undefined);

    const inlineRoot = editor.dom.querySelector(".pages-equation-inline");
    assert.ok(inlineRoot);
    const plainText = [...inlineRoot.querySelectorAll("mtext")].find(
      (el) => el.textContent === "cost",
    );
    const romanText = [...inlineRoot.querySelectorAll("mtext")].find(
      (el) => el.textContent === "roman",
    );
    const monoText = inlineRoot.querySelector('mtext[mathvariant="monospace"]');
    const boldText = inlineRoot.querySelector('mtext[mathvariant="bold"]');
    const italicText = inlineRoot.querySelector('mtext[mathvariant="italic"]');
    const varX = [...inlineRoot.querySelectorAll("mi")].find((el) => el.textContent === "x");
    const mathrmNodes = [...inlineRoot.querySelectorAll('mi[mathvariant="normal"]')];

    assert.ok(plainText);
    assert.match(matchedProp(rules, plainText, "font-family") ?? "", /--font-sans.*Inter/);
    // KaTeX's MathML builder emits bare <mtext> for \textrm{} with no mathvariant,
    // so it inherits the same sans-serif text rule on the MathML path.
    assert.ok(romanText);
    assert.equal(romanText.getAttribute("mathvariant"), null);
    assert.match(matchedProp(rules, romanText, "font-family") ?? "", /--font-sans.*Inter/);

    assert.equal(monoText?.textContent, "id");
    assert.match(matchedProp(rules, monoText, "font-family") ?? "", /--output-mono-font/);
    assert.equal(boldText?.textContent, "bold");
    assert.equal(matchedProp(rules, boldText, "font-weight"), "700");
    assert.equal(italicText?.textContent, "ital");
    assert.equal(matchedProp(rules, italicText, "font-style"), "italic");

    assert.ok(varX);
    assert.equal(matchedProp(rules, varX, "font-family"), undefined);
    assert.equal(mathrmNodes.map((n) => n.textContent).join(""), "rm");
    for (const node of mathrmNodes) {
      assert.equal(matchedProp(rules, node, "font-family"), undefined);
    }

    // Verify KaTeX HTML output applies `.katex .text` sans-serif on text runs,
    // keeps explicit \textrm / \texttt / \textsf on child spans so KaTeX's own
    // rules win, and restores KaTeX_Main for nested `\mathrm{}`.
    const { default: katex } = await import("katex");
    const probe = document.createElement("div");
    probe.innerHTML = katex.renderToString(
      "\\text{cost} = x^2 + \\texttt{id} + \\textrm{serif} + \\textsf{sans} + \\mathrm{rm} + \\text{a $\\mathrm{in}$ b}",
      { displayMode: false, output: "html", strict: "ignore" },
    );
    const htmlText = probe.querySelector(".katex .text");
    assert.ok(htmlText);
    assert.match(matchedProp(rules, htmlText, "font-family") ?? "", /--font-sans.*Inter/);
    assert.equal(probe.querySelector(".katex .texttt")?.textContent, "id");
    assert.equal(
      matchedProp(rules, probe.querySelector(".katex .texttt"), "font-family"),
      undefined,
    );
    assert.equal(probe.querySelector(".katex .textrm")?.textContent, "serif");
    assert.equal(
      matchedProp(rules, probe.querySelector(".katex .textrm"), "font-family"),
      undefined,
    );
    assert.equal(probe.querySelector(".katex .textsf")?.textContent, "sans");
    assert.equal(probe.querySelector(".katex .mathnormal")?.closest(".text"), null);
    const nestedMathrm = probe.querySelector(".katex .text .mathrm");
    assert.equal(nestedMathrm?.textContent, "in");
    assert.match(matchedProp(rules, nestedMathrm, "font-family") ?? "", /KaTeX_Main/);
  } finally {
    editor.dom.remove();
  }
});
