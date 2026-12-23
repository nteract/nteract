import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { richFromSource } from "../model/richtext-test-support.mjs";

// Wordgard mounts real DOM: give it a jsdom window. Its frames never run on
// their own, so each test decides what happens before the next one.
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Text",
  "Range",
  "Selection",
  "DocumentFragment",
  "ShadowRoot",
  "MutationObserver",
  "getComputedStyle",
  "customElements",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "InputEvent",
  "FocusEvent",
  "MouseEvent",
])
  globalThis[name] ??= dom.window[name];
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame = () => 0;
const empty = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = empty;

const { Wordgard } = await import("wordgard/editor");
const { CellSelection, tables } = await import("wordgard/table");
const { GardSelection, GardState, Transaction } = await import("wordgard/state");
const { schema, Strong } = await import("./wordgard-model.ts");
const { createWordgardBinding } = await import("./wordgard-binding.ts");
const { dispatchPeerChange } = await import("./wordgard-peer-change.ts");

const PATH = ["blocks", "one", "richText"];

/**
 * An editor on a Page of "First." and "Second.", its caret drawn at the start,
 * and a peer whose changes reach it as WordgardEditor.tsx passes them on.
 */
function mount(t, source = "First.\n\nSecond.") {
  let doc = A.change(A.from({ blocks: { one: { markdown: source } } }), (d) =>
    richFromSource(d, "one"),
  );
  const observers = new Set();
  const replica = {
    get doc() {
      return doc;
    },
    observeChange(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
  };
  const binding = createWordgardBinding(replica, "one");
  const wg = new Wordgard({
    state: GardState.create({
      doc: binding.current.doc,
      config: [
        ...schema.elements.map((e) => GardState.schemaElement.of(e)),
        tables({ cellContent: "inline", cellSpanning: false }),
      ],
    }),
    parent: document.body,
  });
  t.after(() => {
    binding.destroy();
    wg.dom.remove();
  });
  binding.observe((event) =>
    dispatchPeerChange(wg, event, PATH, { annotations: Transaction.remote.of(true) }),
  );
  wg.contentDOM.tabIndex = 0;
  wg.focus();
  assert.ok(wg.hasFocus);
  wg.dispatch({ selection: { anchor: 1 } });
  wg.flush();
  return {
    wg,
    /** The peer inserts `text` before `at`, or at the end, over `remove` characters. */
    peer(text, at, remove = 0) {
      const before = doc;
      const source = before.blocks.one.richText;
      const index = at ? source.indexOf(at) : source.length;
      assert.ok(index >= 0);
      doc = A.change(before, (d) => A.splice(d, PATH, index, remove, text));
      const event = {
        remote: true,
        patches: A.diff(doc, A.getHeads(before), A.getHeads(doc)),
        patchInfo: { before, after: doc },
      };
      for (const fn of observers) fn(event);
    },
    /** The browser moves the caret to `offset` in paragraph `index`. */
    move(index, offset) {
      document
        .getSelection()
        .collapse(wg.contentDOM.querySelectorAll("p")[index].firstChild, offset);
    },
    /** The text before the caret in its paragraph, in the editor and drawn. */
    caret() {
      const at = wg.state.sel.head;
      const { focusNode, focusOffset } = document.getSelection();
      const before = document.createRange();
      before.setStart(focusNode.closest?.("p") ?? focusNode.parentNode.closest("p"), 0);
      before.setEnd(focusNode, focusOffset);
      const drawn = before.toString();
      const held = at.textblockParent.node
        .textContent()
        .slice(0, at.pos - at.textblockParent.start);
      assert.equal(drawn, held);
      return held;
    },
  };
}

test("a peer's change keeps a caret the browser moved before it", (t) => {
  const { wg, peer, move, caret } = mount(t);
  move(1, 7);
  peer(" Theirs.", "\ufffcSecond");
  wg.flush();
  assert.equal(caret(), "Second.");
});

test("a peer's change keeps a caret the browser moves after it, before the next frame", (t) => {
  const { wg, peer, move, caret } = mount(t);
  peer(" Theirs.", "\ufffcSecond");
  move(1, 7);
  wg.flush();
  assert.equal(caret(), "Second.");
});

test("text a peer types at the caret lands after it, wherever the last frame drew the caret", (t) => {
  const { wg, peer, move, caret } = mount(t);
  move(1, 3);
  peer("XY", "ond.");
  wg.flush();
  assert.equal(caret(), "Sec");
});

test("a selection the editor set and has not drawn wins over the browser's", (t) => {
  const { wg, peer, move, caret } = mount(t);
  move(0, 2);
  wg.dispatch({ selection: { anchor: 16 } });
  peer("Theirs. ", "First");
  wg.flush();
  assert.equal(caret(), "Second.");
});

test("a composition keeps its own caret", (t) => {
  const { wg, peer, move } = mount(t);
  wg.inputState.composing = { changes: 1, target: null };
  move(1, 7);
  peer(" Theirs.", "\ufffcSecond");
  assert.equal(wg.state.selection.head, 1);
  assert.ok(wg.composing);
});

test("a peer's change keeps marks chosen for the next typed text", (t) => {
  const { wg, peer } = mount(t);
  wg.dispatch({ selection: GardSelection.Text.create({ anchor: 1, marks: [Strong] }) });
  peer(" Theirs.");
  assert.deepEqual(wg.state.sel.activeMarks, [Strong]);
});

test("a selected node stays selected", (t) => {
  const { wg, peer } = mount(t, "First.\n\n---\n\nSecond.");
  const rule = wg.state.doc.content[0].length;
  wg.dispatch({ selection: GardSelection.node(rule, wg.state.doc.nodeAt(rule)) });
  peer("Theirs. ", "First");
  assert.ok(wg.state.selection instanceof GardSelection.Node);
  assert.equal(wg.state.selection.from, rule + 8);
});

test("chosen marks stay when a peer replaces the text around the caret", (t) => {
  const { wg, peer } = mount(t);
  wg.dispatch({ selection: GardSelection.Text.create({ anchor: 12, marks: [Strong] }) });
  peer("XY", "cond", 4);
  assert.equal(wg.state.doc.textContent(), "First.\nSeXY.");
  assert.deepEqual(wg.state.sel.activeMarks, [Strong]);
});

test("selected table cells stay selected when a peer rewrites one", (t) => {
  const { wg, peer } = mount(t, "| Alpha | Beta |\n| --- | --- |\n| c | d |");
  const cells = [];
  wg.state.doc.iterate(0, wg.state.doc.length, (node, pos) => {
    if (["Alpha", "Beta"].includes(node.isText ? "" : node.textContent())) cells.push(pos);
  });
  wg.dispatch({ selection: CellSelection.create(wg.state.doc, cells[0], cells[1]) });
  peer("Gamma", "Beta", 4);
  assert.ok(wg.state.selection instanceof CellSelection);
  assert.equal(wg.state.selection.ranges.length, 2);
});

test("a peer's text lands even when the browser's selection can't be read", (t) => {
  const { wg, peer, move } = mount(t);
  move(1, 7);
  wg.observer.pollSelection = () => {
    throw new Error("unreadable");
  };
  peer("Theirs. ", "First");
  assert.equal(wg.state.doc.textContent(), "Theirs. First.\nSecond.");
});
