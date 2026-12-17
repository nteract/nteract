import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";

// Wordgard mounts real DOM: give it a jsdom window for these key tests.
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

const { Wordgard } = await import("wordgard/editor");
const { Leaf } = await import("wordgard/doc");
const { GardState, GardSelection } = await import("wordgard/state");
const { tables } = await import("wordgard/table");
const { Cell, HeaderCell } = await import("wordgard/types");
const { textPath } = await import("../model/richtext.ts");
const { richFromSource } = await import("../model/richtext-test-support.mjs");
const { decode, schema } = await import("./wordgard-model.ts");
const { selectedTable, syncScrollIndicators, tableKeys, tablePresentation } =
  await import("./wordgard-tables.ts");
const { tableMaximization } = await import("./wordgard-table-maximize.ts");

function editor(markdown) {
  const native = A.change(A.from({ blocks: { one: { markdown } } }), (d) =>
    richFromSource(d, "one"),
  );
  const state = GardState.create({
    doc: decode(A.spans(native, textPath("one"))).doc,
    config: [
      ...schema.elements.map((e) => GardState.schemaElement.of(e)),
      tables(),
      tableMaximization,
      tablePresentation,
      tableKeys,
    ],
  });
  return new Wordgard({ state, parent: document.body });
}

function press(wg, key, shiftKey = false) {
  const event = new dom.window.KeyboardEvent("keydown", {
    key,
    keyCode: 9,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  wg.contentDOM.dispatchEvent(event);
  return event;
}

test("Tab and Shift-Tab outside a table leave focus movement to the browser", () => {
  const wg = editor("First paragraph.\n\nSecond paragraph.");
  wg.dispatch({ selection: GardSelection.cursor(5) });
  assert.equal(press(wg, "Tab").defaultPrevented, false);
  assert.equal(press(wg, "Tab", true).defaultPrevented, false);
  assert.equal(wg.state.selection.head, 5, "the editor does not handle the key");
  wg.dom.remove();
});

test("Tab inside a table moves to the next cell and keeps the key", () => {
  const wg = editor("| a | b |\n| --- | --- |\n| c | d |");
  let inside = -1;
  for (let pos = 0; pos < wg.state.doc.length && inside < 0; pos++) {
    wg.dispatch({ selection: GardSelection.cursor(pos) });
    const cell = wg.state.sel.head.matchingParent((node) =>
      [Cell.type, HeaderCell.type].includes(node.type),
    );
    if (selectedTable(wg.state) && cell) inside = wg.state.selection.head;
  }
  assert.ok(inside >= 0, "fixture has a table cell");
  const event = press(wg, "Tab");
  assert.equal(event.defaultPrevented, true);
  assert.notEqual(wg.state.selection.head, inside);
  wg.dom.remove();
});

test("tablePresentation mounts scroll wrapper, proportional colgroup, and header markers", () => {
  const wg = editor(
    [
      "| P | Details |",
      "| --- | --- |",
      "| P0 | Shipped across three pull requests with full verification and release pins |",
    ].join("\n"),
  );
  const block = wg.contentDOM.querySelector(".pages-table-block");
  assert.ok(block, "table sits in .pages-table-block");
  const scroller = block.querySelector(":scope > .pages-table-scroll");
  assert.ok(scroller, "table sits in .pages-table-scroll");
  const cols = [...scroller.querySelectorAll("table > colgroup > col")];
  assert.equal(cols.length, 2);
  const widths = cols.map((col) => parseInt(col.style.width, 10));
  assert.equal(widths[0] + widths[1], 100);
  assert.ok(
    widths[1] > widths[0],
    `Details column (${widths[1]}%) should outsize P (${widths[0]}%)`,
  );
  const headers = [...scroller.querySelectorAll('[data-table-header="true"]')];
  assert.equal(headers.length, 2);
  const toggle = block.querySelector(":scope > .pages-table-actions > .pages-wide-toggle");
  assert.ok(toggle, "table mounts Wide/Fit toggle inside .pages-table-actions");
  assert.equal(block.getAttribute("data-wide"), null);
  toggle.click();
  assert.equal(block.getAttribute("data-wide"), "true");
  toggle.click();
  assert.equal(block.getAttribute("data-wide"), null);
  wg.dom.remove();
});

test("maximizing follows the selected table across edits and releases it when selection leaves", () => {
  const wg = editor("Intro\n\n| A | B |\n| --- | --- |\n| C | D |\n\nEnd");
  const expanded = () => {
    wg.flush();
    return wg.contentDOM.querySelector("[data-table-expanded]");
  };
  const button = () => wg.contentDOM.querySelector(".pages-table-maximize");
  assert.equal(button().getAttribute("aria-label"), "Maximize table");
  button().click();
  assert.ok(expanded());
  assert.equal(button().getAttribute("aria-label"), "Close expanded table");
  assert.ok(selectedTable(wg.state));
  const pos = wg.state.selection.head;
  wg.dispatch({ changes: { from: pos, insert: [Leaf.text("New ")] } });
  assert.ok(expanded().textContent.includes("New A"));
  wg.dispatch({ changes: { from: 2, insert: [Leaf.text("prefix")] } });
  assert.ok(expanded());
  button().click();
  assert.equal(expanded(), null);
  const caret = wg.state.selection.head;
  button().click();
  assert.equal(wg.state.selection.head, caret);
  wg.dispatch({ selection: GardSelection.cursor(2) });
  assert.equal(expanded(), null);
  wg.dom.remove();
});

test("syncScrollIndicators pins only compact first columns and leaves wide first columns scrollable", () => {
  const wg = editor(
    [
      "| CDE award | Elementary | High | Combined |",
      "| --- | ---: | ---: | ---: |",
      "| 2026–27 Student Support and Professional Development Discretionary | $1,624,223 | $3,693,766 | $5,317,989 |",
    ].join("\n"),
  );
  const block = wg.contentDOM.querySelector(".pages-table-block");
  const scroller = block.querySelector(":scope > .pages-table-scroll");
  const firstCell = scroller.querySelector("tr > :first-child");
  assert.ok(firstCell);

  const mockMetrics = ({ scrollWidth, clientWidth, scrollLeft, firstColWidth }) => {
    Object.defineProperty(scroller, "scrollWidth", { value: scrollWidth, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: clientWidth, configurable: true });
    scroller.scrollLeft = scrollLeft;
    firstCell.getBoundingClientRect = () => ({
      top: 0,
      bottom: 40,
      left: 0,
      right: firstColWidth,
      width: firstColWidth,
      height: 40,
      x: 0,
      y: 0,
    });
    syncScrollIndicators(scroller);
  };

  // Narrow mobile viewport with a wide first column: scrollable, NOT sticky.
  mockMetrics({ scrollWidth: 896, clientWidth: 358, scrollLeft: 120, firstColWidth: 390 });
  assert.equal(block.getAttribute("data-scrollable"), "true");
  assert.equal(block.getAttribute("data-sticky-first-col"), null);
  assert.equal(block.getAttribute("data-scroll-left"), "true");
  assert.equal(block.getAttribute("data-scroll-right"), "true");

  // Compact index first column on the same narrow viewport: scrollable AND sticky.
  mockMetrics({ scrollWidth: 896, clientWidth: 358, scrollLeft: 0, firstColWidth: 80 });
  assert.equal(block.getAttribute("data-scrollable"), "true");
  assert.equal(block.getAttribute("data-sticky-first-col"), "true");
  assert.equal(block.getAttribute("data-scroll-left"), null);
  assert.equal(block.getAttribute("data-scroll-right"), "true");

  // Non-scrollable desktop viewport clears both scrollable and sticky markers.
  mockMetrics({ scrollWidth: 896, clientWidth: 960, scrollLeft: 0, firstColWidth: 80 });
  assert.equal(block.getAttribute("data-scrollable"), null);
  assert.equal(block.getAttribute("data-sticky-first-col"), null);
  wg.dom.remove();
});

test("4-column and 6-column tables default to fit and can still widen via the hover toggle", () => {
  const fixtures = [
    {
      label: "4-column",
      cols: "4",
      markdown: [
        "| Milestone | Surface | Owner | Summary and verification notes |",
        "| --- | --- | --- | --- |",
        "| Q3 release | `nteract/nteract` (`apps/pages`) | Platform | Ships proportional column sizing, unbroken currency columns, and clean fit-width tables across desktop and mobile |",
      ].join("\n"),
    },
    {
      label: "6-column",
      cols: "6",
      markdown: [
        "| Priority | Status / PR | Action Item | Repo / Surface | Owner | Details |",
        "| --- | --- | --- | --- | --- | --- |",
        '| **P0** | <mark data-color="green">Merged (3 PRs)</mark> | **Fix username/identity normalization & WorkOS display names** | `Kilo-Org/cloud` + `nteract/nteract` | Kyle | Shipped across nteract#5647, cloud#14597, and cloud#14598 with end-to-end verification |',
      ].join("\n"),
    },
  ];

  for (const { label, cols, markdown } of fixtures) {
    const wg = editor(markdown);
    const block = wg.contentDOM.querySelector(".pages-table-block");
    assert.ok(block, `${label} table mounts .pages-table-block`);
    assert.equal(block.getAttribute("data-table-cols"), cols);
    assert.equal(
      block.getAttribute("data-table-prefers-wide"),
      "true",
      `${label} table keeps prefers-wide metadata`,
    );
    assert.equal(
      block.getAttribute("data-wide"),
      null,
      `${label} table opens in Fit (data-wide unset) by default`,
    );

    const toggle = block.querySelector(":scope > .pages-table-actions > .pages-wide-toggle");
    assert.ok(toggle, `${label} table mounts Wide/Fit toggle`);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    assert.equal(toggle.getAttribute("aria-label"), "Widen table");

    toggle.click();
    assert.equal(block.getAttribute("data-wide"), "true");
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    assert.equal(toggle.getAttribute("aria-label"), "Fit table to page width");

    toggle.click();
    assert.equal(block.getAttribute("data-wide"), null);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    wg.dom.remove();
  }
});

test("tablePresentation auto-right-aligns numeric columns except first-column solo integers and respects explicit alignment", () => {
  const wg = editor(
    [
      "| # | Fruit | Count | Price |",
      "| --- | --- | :--- | --- |",
      "| 1 | Apple | 12 | $1.50 |",
      "| 2 | Banana | 4 | $0.75 |",
      "| 3 | Cherry | 108 | $3.25 |",
    ].join("\n"),
  );
  const rows = [...wg.contentDOM.querySelectorAll("tbody > tr")];
  assert.equal(rows.length, 4);
  for (const row of rows) {
    const cells = [...row.children];
    // Col 0 (# = 1, 2, 3): bare first-column integers stay left (no auto-align).
    assert.equal(cells[0].getAttribute("data-auto-align"), null);
    assert.equal(cells[0].style.textAlign, "");
    // Col 1 (Fruit): text stays left.
    assert.equal(cells[1].getAttribute("data-auto-align"), null);
    // Col 2 (Count): explicit :---: wins over auto-right-align.
    assert.equal(cells[2].getAttribute("data-auto-align"), null);
    assert.equal(cells[2].style.textAlign, "left");
    // Col 3 (Price): unaligned numeric column gets data-auto-align="right".
    assert.equal(cells[3].getAttribute("data-auto-align"), "right");
    assert.equal(cells[3].style.textAlign, "");
  }
  wg.dom.remove();
});
