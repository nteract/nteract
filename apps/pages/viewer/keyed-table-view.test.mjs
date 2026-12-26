import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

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
  "DOMRect",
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
])
  globalThis[name] ??= dom.window[name];
// jsdom has no layout. Wordgard measures after updates; report empty boxes.
const empty = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = empty;

const { GardSelection, GardState, Transaction } = await import("wordgard/state");
const { Wordgard } = await import("wordgard/editor");
const { tables } = await import("wordgard/table");
const { schema, Table } = await import("./wordgard-model.ts");
const { TableRow } = await import("wordgard/types");
const { parseMarkdown } = await import("../model/richtext.ts");
const { tablePresentation, tableKeys, selectedTable } = await import("./wordgard-tables.ts");
const {
  keyedTableView,
  keyProblems,
  keyColumn,
  leaveDeletedRow,
  rowOrder,
  selectedKeyColumn,
  toggleKeyColumn,
} = await import("./keyed-table-view.ts");

const SOURCE = [
  "Intro",
  "",
  "| ID | Cost |",
  "| --- | --- |",
  "| b | $1,200 |",
  "| a | |",
  "| c | 30 |",
  "| c | 4 |",
].join("\n");

function editor(markdown = SOURCE, editable = true, extra = []) {
  const state = GardState.create({
    doc: parseMarkdown(markdown),
    config: [
      schema.elements.map((e) => GardState.schemaElement.of(e)),
      tables({ cellContent: "inline", cellSpanning: false }),
      Wordgard.editable.of(editable),
      keyedTableView,
      tablePresentation,
      tableKeys,
      extra,
    ],
  });
  const wg = new Wordgard({ state, parent: document.body });
  // The DOM is drawn on a frame; these tests read it at once.
  const dispatch = wg.dispatch.bind(wg);
  wg.dispatch = (...specs) => {
    dispatch(...specs);
    wg.flush();
  };
  return wg;
}
const textAt = (wg, text) => {
  let at;
  wg.state.doc.iterate((node, pos) => {
    if (at === undefined && node.isText && String(node.param) === text) at = pos;
  });
  assert.notEqual(at, undefined, text);
  return at;
};
const select = (wg, text) => wg.dispatch({ selection: GardSelection.cursor(textAt(wg, text)) });
const drawn = (wg) =>
  [...wg.contentDOM.querySelectorAll("tr")]
    .filter((row) => !row.hasAttribute("data-row-hidden"))
    .map((row, index) => [Number(row.style.order || index), row.cells[0].textContent])
    .sort(([a], [b]) => a - b)
    .map(([, key]) => key);
const change = (control, value) => {
  control.value = value;
  control.dispatchEvent(new dom.window.Event(control.tagName === "INPUT" ? "input" : "change"));
};

test("row order sorts numbers as numbers, keeps blanks last and hides what a filter misses", () => {
  const rows = [
    ["h", "n"],
    ["b", "$1,200"],
    ["a", ""],
    ["c", "30"],
    ["d", "−4"],
  ];
  const all = { descending: false, filter: "" };
  assert.deepEqual(rowOrder(rows, { ...all, column: 1 }), [0, 3, 4, 2, 1]);
  assert.deepEqual(rowOrder(rows, { ...all, column: 1, descending: true }), [0, 1, 4, 2, 3]);
  assert.deepEqual(rowOrder(rows, { column: -1, descending: false, filter: "3" }), [
    0,
    null,
    null,
    1,
    null,
  ]);
  assert.deepEqual(rowOrder(rows, { column: -1, descending: false, filter: "3" }, 2), [
    0,
    null,
    1,
    2,
    null,
  ]);
});

test("a column becomes the key and stops, and only one column holds it", () => {
  const wg = editor();
  assert.equal(wg.contentDOM.querySelector(".pages-table-tools"), null);
  select(wg, "30");
  assert.ok(toggleKeyColumn(wg));
  assert.ok(selectedKeyColumn(wg.state));
  select(wg, "b");
  assert.ok(!selectedKeyColumn(wg.state));
  assert.ok(toggleKeyColumn(wg));
  const table = () => wg.state.doc.content.find((node) => node.type === Table.type);
  assert.equal(keyColumn(table()), 0);
  assert.equal(wg.contentDOM.querySelectorAll('[data-table-key="true"]').length, 1);
  assert.deepEqual(
    [...keyProblems(table(), 0)],
    [
      [3, "duplicate"],
      [4, "duplicate"],
    ],
  );
  assert.equal(wg.contentDOM.querySelectorAll('[data-key-problem="duplicate"]').length, 2);
  assert.ok(toggleKeyColumn(wg));
  assert.equal(keyColumn(table()), -1);
  wg.dom.remove();
});

test("sorting and filtering change the drawing and not the document", () => {
  const wg = editor();
  select(wg, "b");
  toggleKeyColumn(wg);
  select(wg, "Intro");
  const before = wg.state.doc;
  const tools = wg.contentDOM.querySelector(".pages-table-tools");
  change(tools.querySelector("select"), "0");
  assert.deepEqual(drawn(wg), ["ID", "a", "b", "c", "c"]);
  const last = () => wg.contentDOM.querySelectorAll("tr[data-row-last]");
  assert.deepEqual(
    [...last()].map((row) => row.cells[1].textContent),
    ["4"],
  );
  tools.querySelector("button").click();
  assert.deepEqual(drawn(wg), ["ID", "c", "c", "b", "a"]);
  assert.equal(last()[0].cells[0].textContent, "a");
  change(tools.querySelector("input"), "C");
  assert.deepEqual(drawn(wg), ["ID", "c", "c"]);
  assert.match(tools.textContent, /2 of 4 rows/);
  assert.equal(wg.state.doc, before);
  assert.equal(wg.contentDOM.querySelector(".pages-table-tools"), tools, "the bar keeps its focus");
  change(tools.querySelector("input"), "");
  change(tools.querySelector("select"), "");
  assert.deepEqual(drawn(wg), ["ID", "b", "a", "c", "c"]);
  assert.equal(last().length, 0);
  wg.dom.remove();
});

test("in a view, a selection can't span rows and Tab follows the drawn order", () => {
  const wg = editor();
  select(wg, "b");
  toggleKeyColumn(wg);
  change(wg.contentDOM.querySelector(".pages-table-tools select"), "0");
  wg.dispatch({ selection: GardSelection.range(textAt(wg, "b"), textAt(wg, "30")) });
  assert.ok(wg.state.selection.empty);
  wg.dispatch({ selection: GardSelection.cursor(textAt(wg, "$1,200")) });
  wg.contentDOM.dispatchEvent(
    new dom.window.KeyboardEvent("keydown", {
      key: "Tab",
      keyCode: 9,
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(wg.state.selection.head, textAt(wg, "c"));
  assert.ok(selectedTable(wg.state));
  wg.dom.remove();
});

test("only someone else deleting the caret's own keyed row stops typing", async () => {
  const run = async ({ keyed = true, remote = true, row }) => {
    const reports = [];
    const wg = editor(
      SOURCE,
      true,
      leaveDeletedRow((message) => reports.push(message)),
    );
    if (keyed) {
      select(wg, "b");
      toggleKeyColumn(wg);
    }
    select(wg, "$1,200");
    let hasFocus = true;
    Object.defineProperty(wg, "hasFocus", { get: () => hasFocus });
    wg.contentDOM.blur = () => (hasFocus = false);
    const { node, before } = wg.state.doc
      .resolve(textAt(wg, row))
      .matchingParent((parent) => parent.type === TableRow.type);
    wg.dispatch({
      changes: { from: before, to: before + node.length },
      annotations: Transaction.remote.of(remote),
    });
    await Promise.resolve();
    wg.dom.remove();
    return { reports: reports.length, hasFocus };
  };
  assert.deepEqual(await run({ row: "b" }), { reports: 1, hasFocus: false });
  const typing = { reports: 0, hasFocus: true };
  assert.deepEqual(await run({ row: "a" }), typing);
  assert.deepEqual(await run({ row: "b", remote: false }), typing);
  assert.deepEqual(await run({ row: "b", keyed: false }), typing);
});
