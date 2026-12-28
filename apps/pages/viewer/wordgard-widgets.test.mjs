import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { Leaf } from "wordgard/doc";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { history, undo } from "wordgard/history";
import { Decoration } from "wordgard/editor";
import { schema, CodeBlock, CodeBlockLanguage, LineBreak } from "./wordgard-model.ts";

// These tests exercise native editor transactions; styles and SVG mounting
// are qualified separately by the real-browser Wordgard smoke.
const {
  wordgardWidgets,
  wordgardCodeLanguages,
  selectCodeLanguage,
  diagramFrame,
  maximizeButton,
  createDiagramZoomControls,
  renderedSvg,
} = await import("./wordgard-widgets.ts");

function withDocument(run) {
  const { window } = new JSDOM("<!doctype html><body></body>");
  const previous = globalThis.document;
  globalThis.document = window.document;
  try {
    return run();
  } finally {
    globalThis.document = previous;
    window.close();
  }
}

// The renderer draws a diagram's title inside its SVG; the header must not
// repeat it or label the block as Mermaid.
test("a titled diagram has no visible header label and is named by its title", () =>
  withDocument(() => {
    const { dom, header } = diagramFrame("---\ntitle: Checkout flow\n---\nflowchart LR\nA --> B");
    assert.equal(dom.getAttribute("aria-label"), "Checkout flow");
    assert.equal(header.childElementCount, 0);
    assert.equal(dom.textContent, "");
  }));

test("an untitled diagram has no visible header label and a generic name", () =>
  withDocument(() => {
    const { dom, header } = diagramFrame("flowchart LR\nA --> B");
    assert.equal(dom.getAttribute("aria-label"), "Diagram");
    assert.equal(header.childElementCount, 0);
    assert.equal(dom.textContent, "");
  }));

test("an HTML-looking title stays an attribute value, never markup", () =>
  withDocument(() => {
    const title = "<img src=x onerror=alert(1)><b>bold</b>";
    const { dom } = diagramFrame(`---\ntitle: ${title}\n---\ngraph TD`);
    assert.equal(dom.getAttribute("aria-label"), title);
    assert.equal(dom.querySelector("img, b"), null);
    assert.equal(dom.textContent, "");
  }));

test("Maximize is a labelled dialog opener, hidden until a diagram has rendered", () =>
  withDocument(() => {
    const button = maximizeButton();
    assert.equal(button.getAttribute("aria-label"), "Maximize diagram");
    assert.equal(button.getAttribute("aria-haspopup"), "dialog");
    assert.equal(button.type, "button");
    assert.equal(button.hidden, true);
    const canvas = document.createElement("div");
    assert.equal(renderedSvg(canvas), null);
    canvas.innerHTML = '<div class="pele-zoom"><svg></svg></div>';
    assert.equal(renderedSvg(canvas), null);
    canvas.insertAdjacentHTML("afterbegin", '<svg class="pele"></svg>');
    assert.equal(renderedSvg(canvas)?.getAttribute("class"), "pele");
  }));

function editorFixture(source = "graph TD; A --> B", language) {
  const widgets = wordgardWidgets();
  const tag = language ? CodeBlock.withMarks([CodeBlockLanguage.of(language)]) : CodeBlock;
  const editor = {
    state: GardState.create({
      doc: schema.doc([tag.create(source ? [Leaf.text(source)] : [])]),
      config: [schema.elements.map((e) => GardState.schemaElement.of(e)), widgets, history()],
    }),
    editable: true,
    focused: null,
    dispatch(spec) {
      this.state = this.state.update(spec).state;
    },
    nodeDOM() {
      return { querySelector: () => ({ focus: () => (editor.focused = "preview") }) };
    },
    focus() {
      this.focused = "source";
    },
  };
  return {
    editor,
    block: () => ({ pos: 0, node: editor.state.doc.nodeAt(0) }),
    sourceIsOpen: () => editor.state.field(widgets[0]).has(0),
  };
}

test("choosing Mermaid renders an edited code block without a second Preview action", () => {
  const { editor, block, sourceIsOpen } = editorFixture();
  editor.dispatch({ selection: GardSelection.cursor(6) });
  assert.equal(sourceIsOpen(), true);
  const source = editor.state.doc.textContent();
  assert.equal(selectCodeLanguage(editor, block(), "mermaid"), true);
  assert.equal(block().node.mark(CodeBlockLanguage), "mermaid");
  assert.equal(sourceIsOpen(), false);
  assert.equal(editor.state.selection.head, 0);
  assert.equal(editor.focused, "preview");
  assert.equal(editor.state.doc.textContent(), source);
  editor.dispatch(undo(editor));
  assert.equal(block().node.mark(CodeBlockLanguage), undefined);
  assert.equal(editor.state.doc.textContent(), source);
});

test("choosing Mermaid on empty code keeps an editable source caret", () => {
  const { editor, block, sourceIsOpen } = editorFixture("");
  editor.dispatch({ selection: GardSelection.cursor(1) });
  selectCodeLanguage(editor, block(), "mermaid");
  assert.equal(block().node.mark(CodeBlockLanguage), "mermaid");
  assert.equal(sourceIsOpen(), true);
  assert.equal(editor.state.selection.head, 1);
  assert.equal(editor.focused, "source");
});

test("a peer's language choice preserves local source editing but previews in an untouched editor", () => {
  for (const active of [false, true]) {
    const { editor, sourceIsOpen } = editorFixture();
    if (active) editor.dispatch({ selection: GardSelection.cursor(6) });
    editor.dispatch({
      changes: { from: 0, add: CodeBlockLanguage.of("mermaid") },
      annotations: Transaction.remote.of(true),
    });
    assert.equal(sourceIsOpen(), active);
    assert.equal(editor.state.selection.head, active ? 6 : 0);
  }
});

test("explicit source editing survives remote edits and other language choices stay editable", () => {
  const { editor, block, sourceIsOpen } = editorFixture(undefined, "mermaid");
  editor.dispatch({ selection: GardSelection.cursor(6) });
  editor.dispatch({
    changes: { from: 2, insert: [Leaf.text("x")] },
    annotations: Transaction.remote.of(true),
  });
  assert.equal(sourceIsOpen(), true);
  selectCodeLanguage(editor, block(), "javascript");
  assert.equal(block().node.mark(CodeBlockLanguage), "javascript");
  assert.equal(sourceIsOpen(), true);
  assert.equal(editor.focused, "source");
  selectCodeLanguage(editor, block(), "");
  assert.equal(block().node.mark(CodeBlockLanguage), undefined);
});

test("read-only language selection cannot mutate or focus the editor", () => {
  const { editor, block } = editorFixture();
  editor.editable = false;
  const before = editor.state;
  assert.equal(selectCodeLanguage(editor, block(), "mermaid"), false);
  assert.equal(editor.state, before);
  assert.equal(editor.focused, null);
});

// On an empty last line the caret is at the end of the content. A control
// drawn there would follow the caret in the DOM, and Chromium addresses a
// paste to the node after the caret.
test("a code block's controls are drawn before its content, with none at its end", () => {
  const block = CodeBlock.withMarks([CodeBlockLanguage.of("mermaid")]).create([
    Leaf.text("graph TD"),
    LineBreak,
  ]);
  let state = GardState.create({
    doc: schema.doc([block]),
    config: [
      schema.elements.map((e) => GardState.schemaElement.of(e)),
      wordgardWidgets(),
      wordgardCodeLanguages(["Python"]),
    ],
  });
  // The caret on the empty last line opens the diagram's source.
  const end = block.length - 1;
  state = state.update({ selection: GardSelection.cursor(end) }).state;
  const sets = state.facet(Decoration.Point.source).map((source) => source(state));
  const controls = sets.map((set) => set.at(1)).filter(Boolean);
  assert.equal(controls.length, 2, "the language menu and the Preview button");
  for (const control of controls) assert.ok(control.side < 0);
  for (const set of sets) assert.equal(set.at(end), undefined);
});

test("external diagram zoom controls track fit, zoom state, focus, and viewBox changes", async () => {
  const { window } = new JSDOM("<!doctype html><body></body>");
  const doc = window.document;
  let resizeCallback = null;
  let resizeDisconnects = 0;
  window.ResizeObserver = class {
    constructor(callback) {
      resizeCallback = callback;
    }
    observe() {}
    disconnect() {
      resizeDisconnects++;
      resizeCallback = null;
    }
  };
  try {
    const canvas = doc.createElement("div");
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 1200 400");
    canvas.append(svg);

    const actions = doc.createElement("div");
    actions.className = "wordgard-diagram-actions";
    const controls = createDiagramZoomControls(canvas, doc);
    const copy = doc.createElement("button");
    copy.type = "button";
    actions.append(controls.element, copy);
    doc.body.append(actions, canvas);
    assert.equal(controls.element.hidden, true);
    // Reset leads the right-anchored row, so showing it moves neither neighbour.
    assert.deepEqual(
      [...controls.element.children],
      [controls.reset, controls.zoomOut, controls.zoomIn],
    );

    const calls = [];
    const zoom = {
      fit: 1,
      scale: 1,
      zoomBy(factor) {
        calls.push(["zoomBy", factor]);
        this.scale = Math.min(3, Math.max(this.fit, this.scale * factor));
        svg.setAttribute("viewBox", `0 0 ${1200 / this.scale} ${400 / this.scale}`);
      },
      reset() {
        calls.push(["reset"]);
        this.scale = this.fit;
        svg.setAttribute("viewBox", "0 0 1200 400");
      },
    };

    // Fits without shrinking: controls stay hidden even for viewBox-only SVGs.
    controls.attach(svg, zoom);
    assert.equal(controls.element.hidden, true);

    // Shrunk to fit via ResizeObserver: zoom group appears with Zoom out disabled.
    zoom.fit = 0.8;
    zoom.scale = 0.8;
    resizeCallback();
    assert.equal(controls.element.hidden, false);
    assert.equal(controls.zoomOut.getAttribute("aria-disabled"), "true");
    assert.equal(controls.zoomIn.hasAttribute("aria-disabled"), false);
    assert.equal(controls.reset.hidden, true);

    // Disabled click on Zoom out is ignored.
    controls.zoomOut.click();
    assert.equal(calls.length, 0);

    // Zooming in enables Zoom out and shows Reset.
    controls.zoomIn.click();
    assert.equal(calls.at(-1)[0], "zoomBy");
    assert.equal(controls.zoomOut.hasAttribute("aria-disabled"), false);
    assert.equal(controls.reset.hidden, false);

    // Disabled click at maxScale is ignored.
    zoom.scale = 3;
    controls.sync();
    assert.equal(controls.zoomIn.getAttribute("aria-disabled"), "true");
    const countBefore = calls.length;
    controls.zoomIn.click();
    assert.equal(calls.length, countBefore);

    // Resetting while Reset is focused moves focus to Zoom in instead of losing it.
    controls.reset.focus();
    controls.reset.click();
    assert.equal(calls.at(-1)[0], "reset");
    assert.equal(controls.reset.hidden, true);
    assert.equal(doc.activeElement, controls.zoomIn);

    // External zoom (double-click/pinch/wheel/keys) updates buttons via viewBox mutation.
    zoom.scale = 1.6;
    svg.setAttribute("viewBox", "0 0 750 250");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(controls.reset.hidden, false);
    assert.equal(controls.zoomOut.hasAttribute("aria-disabled"), false);

    // Re-attaching to a replacement SVG ignores mutations on the old SVG.
    const nextSvg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    nextSvg.setAttribute("width", "1200");
    nextSvg.setAttribute("viewBox", "0 0 1200 400");
    zoom.scale = zoom.fit;
    controls.attach(nextSvg, zoom);
    assert.equal(controls.reset.hidden, true);
    zoom.scale = 1.8;
    svg.setAttribute("viewBox", "0 0 667 222");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(controls.reset.hidden, true);
    nextSvg.setAttribute("viewBox", "0 0 667 222");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(controls.reset.hidden, false);

    // Hiding controls while focused moves focus to the next visible action button.
    controls.zoomIn.focus();
    zoom.fit = 1;
    zoom.scale = 1;
    resizeCallback();
    assert.equal(controls.element.hidden, true);
    assert.equal(doc.activeElement, copy);

    // Detaching on error disconnects ResizeObserver too.
    const disconnectsBefore = resizeDisconnects;
    controls.attach(null, undefined);
    assert.equal(resizeDisconnects, disconnectsBefore + 1);
    assert.equal(resizeCallback, null);

    // Dispose hides controls and ignores subsequent mutations.
    controls.dispose();
    assert.equal(controls.element.hidden, true);
    nextSvg.setAttribute("viewBox", "0 0 600 200");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(controls.element.hidden, true);
  } finally {
    window.close();
  }
});
