import { ChangeSet, Elt, Plot, Slice } from "wordgard/doc";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { KeyBinding, Decoration, Widget, Wordgard as WordgardView } from "wordgard/editor";
import { addRow } from "wordgard/table";
import { Table, TableRow, Cell, HeaderCell } from "wordgard/types";
import { Alignment } from "./wordgard-model.ts";
import { validAlignment } from "../model/node-registry.ts";
import { computeTableLayout, shouldPinFirstColumn } from "../model/table-layout.ts";
import { browserTableMeasurer, onTableFontsLoaded } from "./table-metrics.ts";
import { expandedTable, tableMaximizeButton } from "./wordgard-table-maximize.ts";
import { createWideToggle, widePreference } from "./wide-blocks.ts";
import {
  keyColumn,
  keyProblems,
  tableToolsWidget,
  tableViews,
  viewOrder,
} from "./keyed-table-view.ts";

export type PosPlot = import("wordgard/doc").Pos.Plot;
export type Wordgard = import("wordgard/editor").Wordgard;

export const selectedTable = (state: GardState): PosPlot | null =>
  state.sel.head.matchingParent((node) => node.type === Table.type);

const selectedCell = (state: GardState): PosPlot | null =>
  state.sel.head.matchingParent((node) => node.type === Cell.type || node.type === HeaderCell.type);

const isCell = (type: unknown) => type === Cell.type || type === HeaderCell.type;

// A pasted slice that starts with a table arrives open down to its first
// cell's text: the cell, row and table tags are its context, not its
// content. Fitted after text in a paragraph, that first cell's text joins
// the paragraph and the table lands without it. Outside a table, put the
// context's tags back in front, so the table pastes whole after the text.
// A table that is also the end of the copy is open there too, and gets its
// end tokens, so text after the caret stays out of its last cell.
// Inside a table the open slice stays: it fills cells from the caret's.
// A slice with no second cell or row is text copied from one cell, and
// pastes as text.
export const pasteWholeTables = WordgardView.clipboardInputFilter.of((slice, state) => {
  const table = slice.context.findIndex((tag) => tag.type === Table.type);
  if (table < 0 || selectedTable(state)) return slice;
  if (
    !slice.content.some(
      (token) => "type" in token && (isCell(token.type) || token.type === TableRow.type),
    )
  )
    return slice;
  const content = [...slice.context.slice(0, table + 1).reverse(), ...slice.content];
  // Tags open a level and end tokens close one; whole nodes and text do neither.
  let depth = 0;
  for (const token of content) {
    if (token === Plot.End) depth--;
    else if (token instanceof Plot.Tag) depth++;
    if (!depth) break;
  }
  for (; depth > 0; depth--) content.push(Plot.End);
  return Slice.of(content, slice.context.slice(table + 1));
});

// Past this many cells a table's cells are laid out apart from each other
// (wordgard.css), which is most of what a keystroke costs in one that size.
const LARGE_TABLE_CELLS = 1000;

const tableMetricsRefresh = Transaction.Annotation.define<boolean>();

type TableActionsValue = {
  blockKey: string;
  expanded: boolean | undefined;
};

const tableActionsSync = new WeakMap<Node, () => void>();

const tableActionsWidget: Widget.Type<TableActionsValue> = Widget.define({
  eq: (a, b) => a.blockKey === b.blockKey && a.expanded === b.expanded,
  render(value, editor) {
    const bar = document.createElement("div");
    bar.className = "wordgard-diagram-actions pages-table-actions";
    const toggle = createWideToggle({
      target: () => bar.closest(".pages-table-block"),
      blockKey: value.blockKey,
      defaultWide: false,
      noun: "table",
    });
    bar.append(toggle.button);
    if (value.expanded !== undefined) bar.append(tableMaximizeButton(editor, value.expanded));
    tableActionsSync.set(bar, toggle.sync);
    return bar;
  },
  connect(_value, dom) {
    tableActionsSync.get(dom)?.();
  },
  propagateEvent: () => false,
});

// Best-effort view-local key (index + opening header prefix). Concurrent table
// insertions above or edits to the first header cell fall back to defaultWide.
function tableBlockKey(table: Plot, index: number): string {
  const firstRow = table.content[0];
  let headerSample = "";
  if (firstRow?.isPlot) {
    for (const cell of firstRow.content) {
      if (!cell.isPlot) continue;
      for (const child of cell.content) {
        if (child.isText) headerSample += String(child.param ?? "");
      }
      if (headerSample.length >= 24) break;
    }
  }
  const slug = headerSample.trim().slice(0, 24).toLowerCase();
  return `table:${index}:${slug}`;
}

function buildTableDecorations(state: GardState): Decoration.Point.Set {
  const { doc } = state;
  const active = state.field(expandedTable, false);
  const measure = browserTableMeasurer() ?? undefined;
  const entries: [Decoration.Point, number][] = [];
  let tableIndex = 0;
  doc.iterate((node, position) => {
    if (node.type !== Table.type || !node.isPlot) return;
    const layout = computeTableLayout(node, { measure });
    const blockKey = tableBlockKey(node, tableIndex++);
    const wide = widePreference(null, blockKey, false);
    const cols = layout.columns.map((col) =>
      Elt.mk<Widget>("col", { style: `width: ${col.widthPct}%` }),
    );
    const tableAttrs: Record<string, string> = {};
    if (layout.minWidthPx > 0) {
      tableAttrs.style = `--pages-table-min-width: ${layout.minWidthPx}px`;
    }
    const blockAttrs: Record<string, string> = {
      class: "pages-table-block",
      "data-table-cols": String(layout.columns.length),
    };
    if (layout.prefersWide) blockAttrs["data-table-prefers-wide"] = "true";
    if (node.content.length * layout.columns.length > LARGE_TABLE_CELLS)
      blockAttrs["data-table-large"] = "true";
    if (active === position) blockAttrs["data-table-expanded"] = "true";
    if (wide) blockAttrs["data-wide"] = "true";

    // Only Page editors hold views; elsewhere a keyed table draws as any other.
    const views = state.field(tableViews, false);
    const key = views ? keyColumn(node) : -1;
    const problems = key >= 0 ? keyProblems(node, key) : undefined;
    const view = key >= 0 ? viewOrder(state, node, position) : null;
    const lastPlace = view?.order.reduce<number>((last, place) => Math.max(last, place ?? 0), 0);
    if (view) blockAttrs["data-table-view"] = view.sorted ? "sorted" : "filtered";
    if (view?.sorted) {
      const tracks = `--pages-table-columns: ${layout.columns.map((col) => `${col.widthPct}fr`).join(" ")}`;
      tableAttrs.style = tableAttrs.style ? `${tableAttrs.style}; ${tracks}` : tracks;
    }

    const tableChildren = cols.length
      ? [Elt.mk<Widget>("colgroup", cols), Elt.mk<Widget>("tbody", [0])]
      : [Elt.mk<Widget>("tbody", [0])];

    entries.push([
      Decoration.Point.shape(
        Elt.mk<Widget>("div", blockAttrs, [
          tableActionsWidget.of({
            blockKey,
            expanded: active === undefined ? undefined : active === position,
          }),
          ...(key >= 0 ? [tableToolsWidget.of(null)] : []),
          Elt.mk<Widget>("div", { class: "pages-table-scroll" }, [
            Elt.mk<Widget>("table", tableAttrs, tableChildren),
          ]),
        ]),
      ),
      position,
    ]);

    let rowPos = position + 1;
    node.content.forEach((row, index) => {
      if (row.isPlot) {
        let cellPos = rowPos + 1;
        const place = view?.order[index];
        if (place === null)
          entries.push([Decoration.Point.attributes({ "data-row-hidden": "true" }), rowPos]);
        else if (view && (view.sorted || place === lastPlace))
          entries.push([
            Decoration.Point.attributes({
              ...(view.sorted && { role: "row", style: `order: ${place}` }),
              ...(place === lastPlace && { "data-row-last": "true" }),
            }),
            rowPos,
          ]);
        const problem = problems?.get(index);
        row.content.forEach((cell, colIndex) => {
          const align = cell.mark(Alignment);

          const attrs: Record<string, string> = {
            role: index === 0 ? "columnheader" : "cell",
            "data-table-header": String(index === 0),
          };
          if (validAlignment(align)) {
            attrs.style = `text-align: ${align}`;
          } else {
            // Use a separate attribute so Wordgard's Alignment.parseRules never
            // persists inferred numeric alignment as an explicit cell mark.
            const defaultAlign = layout.columns[colIndex]?.defaultAlign;
            if (defaultAlign) attrs["data-auto-align"] = defaultAlign;
          }
          if (problem && colIndex === key) {
            attrs["data-key-problem"] = problem;
            attrs.title =
              problem === "empty"
                ? "This row has no key, so agents can't address it"
                : "Another row has this key, so agents can't address either one";
          }
          entries.push([Decoration.Point.attributes(attrs), cellPos]);
          cellPos += cell.length;
        });
      }
      rowPos += row.length;
    });
    return false;
  });
  return Decoration.Point.set(entries);
}

// Header appearance follows the first row without replacing shared cell markers.
// Concurrent row insertion must never turn the same retained header text into
// two independently authored replacement cells. Column widths are cached in a
// state field so selection and presence updates do not re-measure every table.
const tablePresentationField: GardState.Field<Decoration.Point.Set> = GardState.Field.define({
  create: buildTableDecorations,
  update: (value: Decoration.Point.Set, tr: Transaction) =>
    tr.docChanged ||
    tr.annotation(tableMetricsRefresh) ||
    tr.startState.field(tableViews, false) !== tr.state.field(tableViews, false) ||
    // The row being edited stays in a filtered view until the caret leaves.
    (tr.selection && tr.state.field(tableViews, false)?.size) ||
    tr.startState.field(expandedTable, false) !== tr.state.field(expandedTable, false)
      ? buildTableDecorations(tr.state)
      : value,
});

function firstColumnWidth(scrollEl: HTMLElement): number {
  const firstCell = scrollEl.querySelector("tr > :first-child");
  return firstCell ? firstCell.getBoundingClientRect().width : 0;
}

function stickyFirstColumnWidth(scrollEl: HTMLElement): number {
  const block = scrollEl.closest(".pages-table-block");
  if (block?.getAttribute("data-sticky-first-col") !== "true") return 0;
  return firstColumnWidth(scrollEl);
}

function isSelectionInFirstColumn(state: GardState): boolean {
  const cell = selectedCell(state);
  const row = state.sel.head.matchingParent((node) => node.type === TableRow.type);
  if (!cell || !row) return false;
  return cell.before === row.start;
}

export function syncScrollIndicators(scrollEl: HTMLElement): void {
  const block = scrollEl.closest(".pages-table-block");
  if (!block) return;
  // Keep the labels visible in tall tables, unless a long header would
  // crowd out the body (for example, above the on-screen keyboard).
  if (block.hasAttribute("data-table-expanded")) {
    const header = scrollEl.querySelector("tr");
    block.toggleAttribute(
      "data-pin-header",
      !!header && header.getBoundingClientRect().height < scrollEl.clientHeight / 3,
    );
  } else block.removeAttribute("data-pin-header");
  const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
  const scrollable = maxScroll > 1;
  if (scrollable) {
    block.setAttribute("data-scrollable", "true");
    if (shouldPinFirstColumn(firstColumnWidth(scrollEl), scrollEl.clientWidth)) {
      block.setAttribute("data-sticky-first-col", "true");
    } else {
      block.removeAttribute("data-sticky-first-col");
    }
    if (scrollEl.scrollLeft > 1) block.setAttribute("data-scroll-left", "true");
    else block.removeAttribute("data-scroll-left");
    if (scrollEl.scrollLeft < maxScroll - 1) block.setAttribute("data-scroll-right", "true");
    else block.removeAttribute("data-scroll-right");
  } else {
    block.removeAttribute("data-scrollable");
    block.removeAttribute("data-sticky-first-col");
    block.removeAttribute("data-scroll-left");
    block.removeAttribute("data-scroll-right");
  }
}

// Wordgard's built-in scrollTo only walks upward from wg-scroller, so an inner
// horizontal table scroller needs this handler to keep typed or Tab-selected
// cells in view (clear of the sticky first column on narrow screens).
const tableScrollHandler = WordgardView.scrollHandler.of((wg, target) => {
  const scrollTarget = target as typeof target & { assoc?: 1 | -1; spec?: WordgardView.ScrollSpec };
  const resolved = wg.state.doc.resolve(Math.min(scrollTarget.from, wg.state.doc.length));
  const tablePlot = resolved.matchingParent((node) => node.type === Table.type);
  if (!tablePlot) return false;
  const blockDom = wg.nodeDOM(tablePlot.before);
  if (!(blockDom instanceof Element)) return false;
  const scrollEl = blockDom.querySelector<HTMLElement>(":scope > .pages-table-scroll");
  const expanded = blockDom.hasAttribute("data-table-expanded");
  if (!scrollEl || (!expanded && scrollEl.scrollWidth <= scrollEl.clientWidth + 1)) return false;

  const coords = wg.coordsAtPos(
    scrollTarget.from,
    scrollTarget.from === scrollTarget.to ? (scrollTarget.assoc ?? 1) : 1,
  );
  if (!coords) return false;
  const box = scrollEl.getBoundingClientRect();
  const stickyW = isSelectionInFirstColumn(wg.state) ? 0 : stickyFirstColumnWidth(scrollEl);
  const margin = 12;
  const visibleLeft = box.left + stickyW + margin;
  const visibleRight = box.right - margin;
  if (coords.left < visibleLeft) {
    scrollEl.scrollLeft = Math.max(0, scrollEl.scrollLeft - (visibleLeft - coords.left));
  } else if (coords.right > visibleRight) {
    scrollEl.scrollLeft = Math.min(
      scrollEl.scrollWidth - scrollEl.clientWidth,
      scrollEl.scrollLeft + (coords.right - visibleRight),
    );
  }
  if (expanded) {
    const header = blockDom.hasAttribute("data-pin-header") ? scrollEl.querySelector("tr") : null;
    const visibleTop = box.top + margin + (header?.getBoundingClientRect().height ?? 0);
    const row = resolved.matchingParent((node) => node.type === TableRow.type);
    if (header && row?.before === tablePlot.start) return true;
    if (scrollTarget.spec?.y === "center")
      scrollEl.scrollTop += coords.top - (visibleTop + box.bottom) / 2;
    else if (coords.top < visibleTop) scrollEl.scrollTop -= visibleTop - coords.top;
    else if (coords.bottom > box.bottom - margin)
      scrollEl.scrollTop += coords.bottom - box.bottom + margin;
  }
  syncScrollIndicators(scrollEl);
  // Inline tables still rely on Wordgard for vertical page scrolling.
  return expanded;
});

// Wordgard paints its local caret inside wg-cursor-layer (outside wg-content)
// and does not listen to descendant horizontal scrollers. Keep the local caret
// aligned and clipped when a reader scrolls an overflowing table, and keep
// scroll-edge shadow attributes and font-load re-measurements in sync.
const tableScrollSync = WordgardView.Plugin.define((wg) => {
  let stopFonts: (() => void) | null = null;
  let observer: ResizeObserver | null = null;
  const observed = new Set<HTMLElement>();
  let caretFrame = 0;

  const clearCaretClip = () => {
    const cursor = wg.dom.querySelector<HTMLElement>("wg-cursor");
    if (cursor && cursor.style.visibility === "hidden") cursor.style.visibility = "";
  };

  const syncCaretToScroller = (scrollEl: HTMLElement) => {
    if (caretFrame) cancelAnimationFrame(caretFrame);
    caretFrame = requestAnimationFrame(() => {
      caretFrame = 0;
      const cursor = wg.dom.querySelector<HTMLElement>("wg-cursor");
      const layer = wg.dom.querySelector<HTMLElement>("wg-cursor-layer");
      if (!cursor || !layer || !wg.state.selection.isCursor) return;
      const tablePlot = selectedTable(wg.state);
      if (!tablePlot) return;
      const blockDom = wg.nodeDOM(tablePlot.before);
      if (!(blockDom instanceof Element) || !blockDom.contains(scrollEl)) return;

      const coords = wg.coordsAtPos(wg.state.selection.head, 1);
      if (!coords) return;
      const box = scrollEl.getBoundingClientRect();
      const stickyW = isSelectionInFirstColumn(wg.state) ? 0 : stickyFirstColumnWidth(scrollEl);
      const visibleLeft = box.left + stickyW;
      const visibleRight = box.right;
      if (coords.left < visibleLeft || coords.left > visibleRight) {
        cursor.style.visibility = "hidden";
        return;
      }
      cursor.style.visibility = "";
      const layerBox = layer.getBoundingClientRect();
      cursor.style.left = `${coords.left - layerBox.left}px`;
      cursor.style.top = `${coords.top - layerBox.top}px`;
    });
  };

  const onScroll = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.classList.contains("pages-table-scroll"))
      return;
    syncScrollIndicators(target);
    syncCaretToScroller(target);
  };

  const refreshScrollers = () => {
    const current = new Set(wg.contentDOM.querySelectorAll<HTMLElement>(".pages-table-scroll"));
    for (const el of observed) {
      if (!current.has(el)) {
        observer?.unobserve(el);
        observed.delete(el);
      }
    }
    for (const el of current) {
      if (!observed.has(el)) {
        observer?.observe(el);
        observed.add(el);
      }
      syncScrollIndicators(el);
    }
  };

  return {
    connect() {
      wg.contentDOM.addEventListener("scroll", onScroll, true);
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver((entries) => {
          for (const entry of entries) {
            if (entry.target instanceof HTMLElement) syncScrollIndicators(entry.target);
          }
        });
      }
      stopFonts = onTableFontsLoaded(() => {
        if (wg.dom.isConnected && !wg.composing) {
          wg.dispatch({ annotations: tableMetricsRefresh.of(true) });
        }
      });
      refreshScrollers();
    },
    docUpdate() {
      clearCaretClip();
      refreshScrollers();
    },
    update(update) {
      if (update.selectionSet || update.docChanged) clearCaretClip();
      if (update.transactions.some((tr) => tr.annotation(tableMetricsRefresh))) {
        refreshScrollers();
      }
    },
    disconnect() {
      if (caretFrame) cancelAnimationFrame(caretFrame);
      caretFrame = 0;
      wg.contentDOM.removeEventListener("scroll", onScroll, true);
      observer?.disconnect();
      observer = null;
      observed.clear();
      stopFonts?.();
      stopFonts = null;
    },
  };
});

export const tablePresentation = [
  tablePresentationField,
  Decoration.Point.source.of((state) => state.field(tablePresentationField)),
  tableScrollHandler,
  tableScrollSync,
];

export function insertTable(editor: Wordgard, columns: number = 3, rows: number = 3): boolean {
  if (!editor.editable || selectedTable(editor.state)) return false;
  // A table inserted over a node selection would replace the node.
  if (editor.state.selection instanceof GardSelection.Node) return false;
  if (![columns, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 20)) return false;
  const table = Table.create(
    Array.from({ length: rows }, (_, r) =>
      TableRow.create(Array.from({ length: columns }, () => (r ? Cell : HeaderCell).create([]))),
    ),
  );
  const { from, to } = editor.state.selection;
  const changes = ChangeSet.create(editor.state.doc, { from, to, fit: [table] });
  const position = changes.findInserted((tag) => tag.type === Table.type);
  editor.dispatch({
    changes,
    selection: (cx) => GardSelection.near(cx, position == null ? from : position + 3, 1),
    scrollIntoView: true,
    userEvent: "insert.table",
  });
  return true;
}

export function moveTableCell(editor: Wordgard, direction: number): boolean {
  if (!editor.editable) return false;
  const table = selectedTable(editor.state),
    cell = selectedCell(editor.state);
  if (!table || !cell) return false;

  const positions: number[] = [];
  let pos = table.start;
  for (const row of table.node.content) {
    if (row.isPlot) {
      let at = pos + 1;
      for (const entry of row.content) {
        positions.push(at);
        at += entry.length;
      }
    }
    pos += row.length;
  }
  // In a sorted or filtered view, Tab follows the rows as they are drawn.
  const order = viewOrder(editor.state, table.node, table.before)?.order;
  if (order) {
    const width = table.node.content.map((row) => (row.isPlot ? row.content.length : 0));
    const byRow = width.map((count) => positions.splice(0, count));
    order
      .flatMap((place, row) => (place === null ? [] : [[place, row]]))
      .sort(([a], [b]) => a - b)
      .forEach(([, row]) => positions.push(...byRow[row]));
  }
  const index = positions.indexOf(cell.before);
  if (index < 0) return false;
  const next = positions[index + direction];
  if (next !== undefined) {
    editor.dispatch({ selection: GardSelection.cursor(next + 1), scrollIntoView: true });
    return true;
  }
  // A blank row appended here would sort or filter out of place.
  if (direction < 0 || order) return false;
  const append = addRow({ state: editor.state }, "after");
  if (!append) return false;
  editor.dispatch(append);
  const updated = selectedTable(editor.state);
  if (!updated) return false;
  const last = updated.node.content.at(-1);
  if (!last) return false;
  editor.dispatch({
    selection: GardSelection.cursor(updated.after - last.length + 1),
    scrollIntoView: true,
  });
  return true;
}

// Wordgard prevents the default for every matched key unless the binding sets
// allowDefault. Outside a table these commands return false, so allowDefault
// lets Tab and Shift-Tab move focus instead of trapping keyboard users.
export const tableKeys = [
  KeyBinding.of({ key: "Tab", run: (editor) => moveTableCell(editor, 1), allowDefault: true }),
  KeyBinding.of({
    key: "Shift-Tab",
    run: (editor) => moveTableCell(editor, -1),
    allowDefault: true,
  }),
];
