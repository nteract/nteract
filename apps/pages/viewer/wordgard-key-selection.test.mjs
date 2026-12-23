import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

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
const { GardState } = await import("wordgard/state");
const { decode, schema } = await import("./wordgard-model.ts");
const { keySelection, mayRunCommand } = await import("./wordgard-key-selection.ts");

const paragraph = (value) => [
  { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
  { type: "text", value },
];

/** An editor with "Second." selected, as drawn in the DOM. */
function mount(t) {
  const state = GardState.create({
    doc: decode([...paragraph("First."), ...paragraph("Second.")]).doc,
    config: [...schema.elements.map((e) => GardState.schemaElement.of(e)), keySelection],
  });
  const wg = new Wordgard({ state, parent: document.body });
  t.after(() => wg.dom.remove());
  wg.contentDOM.tabIndex = 0;
  wg.focus();
  assert.ok(wg.hasFocus);
  wg.dispatch({ selection: { anchor: 9, head: 16 } });
  wg.flush();
  return wg;
}
const texts = (wg) => wg.state.doc.content.map((node) => node.textContent());
const press = (wg, key) =>
  wg.contentDOM.dispatchEvent(
    new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );

test("Enter splits where the browser's caret is, before the frame that reads it", (t) => {
  const wg = mount(t);
  const first = wg.contentDOM.querySelector("p").firstChild;
  document.getSelection().collapse(first, first.length);
  press(wg, "Enter");
  assert.deepEqual(texts(wg), ["First.", "", "Second."]);
});

test("a selection the editor set and has not drawn wins over the browser's", (t) => {
  const wg = mount(t);
  wg.dispatch({ selection: { anchor: 7 } });
  press(wg, "Enter");
  assert.deepEqual(texts(wg), ["First.", "", "Second."]);
});

test("command keys read the selection; typing, modifiers and composition don't", () => {
  const event = (key, more) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    ...more,
  });
  for (const key of ["Enter", "Backspace", "Tab", "ArrowLeft"])
    assert.equal(mayRunCommand(event(key)), true, key);
  assert.equal(mayRunCommand(event("b", { metaKey: true })), true);
  for (const key of ["a", " ", "\u{1f600}", "Shift", "Meta", "Unidentified", "Process", "Dead"])
    assert.equal(mayRunCommand(event(key)), false, key);
  assert.equal(mayRunCommand(event("Enter", { isComposing: true })), false);
});
