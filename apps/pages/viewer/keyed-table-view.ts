// Sort and filter for a keyed table, as this browser's reading view.
//
// The view never touches the document: it hides rows and draws them in
// another order with row attributes, so stored rows, node ids and other
// people's screens stay as they are. It is gone on reload.
//
// A cell can be edited in the view. A selection can't span rows there: rows
// that look adjacent may have others stored between them, and deleting or
// typing over the span would take those too.
import type { ChangeSet, Node, Plot } from "wordgard/doc";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { Widget, Wordgard } from "wordgard/editor";
import { Cell, HeaderCell, Table, TableRow } from "wordgard/types";
import { normalizeKey } from "../model/keyed-tables-shape.ts";
import { TableKey } from "./wordgard-model.ts";

type Editor = import("wordgard/editor").Wordgard;

export type TableView = {
  /** The position before the header cell of the sorted column, or null. */
  sortCell: number | null;
  descending: boolean;
  filter: string;
};
/** Views by the position before their table. */
type TableViews = ReadonlyMap<number, TableView>;

const EMPTY: TableView = { sortCell: null, descending: false, filter: "" };
const NONE: TableViews = new Map();
const idle = (view: TableView) => view.sortCell === null && !view.filter.trim();

const setView = Transaction.Annotation.define<{ table: number; view: TableView }>();

export const tableViews = GardState.Field.define<TableViews>({
  create: () => NONE,
  update(value, tr) {
    const set = tr.annotation(setView);
    if (!set && (!value.size || !tr.docChanged)) return value;
    const next = new Map<number, TableView>();
    for (const [pos, view] of value) {
      const table = tr.changes.mapPos(pos, 1, "after");
      if (table === null || tr.newDoc.nodeAt(table)?.type !== Table.type) continue;
      const cell = view.sortCell === null ? null : tr.changes.mapPos(view.sortCell, 1, "after");
      next.set(table, { ...view, sortCell: cell });
    }
    if (set) {
      if (idle(set.view)) next.delete(set.table);
      else next.set(set.table, set.view);
    }
    return next.size ? next : NONE;
  },
});

const text = (node: Node | undefined): string => {
  if (!node?.isPlot) return "";
  let out = "";
  for (const part of node.content) if (part.isText) out += String(part.param ?? "");
  return out;
};
const cellsOf = (row: Node): readonly Node[] => (row.isPlot ? row.content : []);

/** The column whose header carries the row key, or -1. The first one wins,
 * as it does for an agent (model/keyed-tables.ts). */
export const keyColumn = (table: Plot): number =>
  table.content.length
    ? cellsOf(table.content[0]).findIndex((cell) => cell.mark(TableKey) === true)
    : -1;

/** What is wrong with each body row's key, by row index: another row has it
 * too, or it is empty. */
export function keyProblems(table: Plot, column: number): Map<number, "duplicate" | "empty"> {
  const seen = new Map<string, number>();
  const problems = new Map<number, "duplicate" | "empty">();
  table.content.forEach((row, index) => {
    if (!index) return;
    const key = normalizeKey(text(cellsOf(row)[column]));
    const first = seen.get(key);
    if (!key) problems.set(index, "empty");
    else if (first === undefined) seen.set(key, index);
    else {
      problems.set(first, "duplicate");
      problems.set(index, "duplicate");
    }
  });
  return problems;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const numberOf = (value: string) => {
  const plain = value.replace(/[$€£¥,%\s]/g, "").replace(/^[−–]/, "-");
  return plain && Number.isFinite(Number(plain)) ? Number(plain) : null;
};

/**
 * Where each stored row is drawn: `order[i]` is stored row i's place, or null
 * when the filter hides it. Row 0, the header, is always first. Empty cells
 * sort last in either direction, and equal ones keep their stored order.
 * Row `keep`, the one being edited, is never hidden.
 */
export function rowOrder(
  rows: readonly (readonly string[])[],
  { column, descending, filter }: { column: number; descending: boolean; filter: string },
  keep = -1,
): (number | null)[] {
  const wanted = filter.trim().toLowerCase();
  const shown = rows.flatMap((cells, index) =>
    index > 0 &&
    (index === keep || !wanted || cells.some((cell) => cell.toLowerCase().includes(wanted)))
      ? [index]
      : [],
  );
  if (column >= 0) {
    const values = new Map(shown.map((index) => [index, (rows[index][column] ?? "").trim()]));
    const numbers = new Map([...values].map(([index, value]) => [index, numberOf(value)]));
    const numeric = [...values].every(([index, value]) => !value || numbers.get(index) !== null);
    shown.sort((a, b) => {
      const x = values.get(a)!,
        y = values.get(b)!;
      if (!x || !y) return Number(!x) - Number(!y) || a - b;
      const by = numeric ? numbers.get(a)! - numbers.get(b)! : collator.compare(x, y);
      return (descending ? -by : by) || a - b;
    });
  }
  const order: (number | null)[] = rows.map((_, index) => (index ? null : 0));
  shown.forEach((index, place) => (order[index] = place + 1));
  return order;
}

const rowIndexAt = (table: Plot, start: number, pos: number): number => {
  let at = start;
  for (let index = 0; index < table.content.length; index++) {
    at += table.content[index].length;
    if (pos < at) return index;
  }
  return -1;
};

const headerColumn = (table: Plot, tablePos: number, cell: number | null): number => {
  if (cell === null || !table.content.length) return -1;
  let at = tablePos + 2;
  return cellsOf(table.content[0]).findIndex((node) => {
    const here = at;
    at += node.length;
    return here === cell;
  });
};

/** The view's row order for the table before `pos`, or null with no view. */
export function viewOrder(
  state: GardState,
  table: Plot,
  pos: number,
): { order: (number | null)[]; sorted: boolean } | null {
  const view = state.field(tableViews, false)?.get(pos);
  if (!view) return null;
  const { head } = state.selection;
  const inside = head > pos && head < pos + table.length;
  const column = headerColumn(table, pos, view.sortCell);
  return {
    order: rowOrder(
      table.content.map((row) => cellsOf(row).map(text)),
      { column, descending: view.descending, filter: view.filter },
      inside ? rowIndexAt(table, pos + 1, head) : -1,
    ),
    sorted: column >= 0,
  };
}

const selectedTableAt = (selection: GardSelection, doc: Plot.Doc) =>
  doc.resolve(selection.head).matchingParent((node) => node.type === Table.type);

// A selection across rows of a viewed table becomes a caret at its head.
const oneRowSelections = Transaction.extender.of((tr) => {
  const set = tr.annotation(setView);
  const views = tr.startState.field(tableViews, false);
  if (!set && (!views?.size || (!tr.selection && !tr.docChanged))) return null;
  const { newSelection: selection } = tr;
  // A cell rectangle holds a range for each cell.
  const from = Math.min(...selection.ranges.map((range) => range.from));
  const to = Math.max(...selection.ranges.map((range) => range.to));
  if (from === to) return null;
  const table = selectedTableAt(selection, tr.newDoc);
  if (!table || from < table.start || to >= table.after) return null;
  const viewed =
    set?.table === table.before ||
    [...(views?.keys() ?? [])].some((pos) => tr.changes.mapPos(pos, 1, "after") === table.before);
  if (!viewed) return null;
  const row = (pos: number) => rowIndexAt(table.node, table.start, pos);
  if (row(from) === row(to)) return null;
  return { selection: (cx) => GardSelection.near(cx, selection.head, 1), sequential: true };
});

export function selectedKeyColumn(state: GardState): boolean {
  const table = state.sel.head.matchingParent((node) => node.type === Table.type);
  const cell = state.sel.head.matchingParent(
    (node) => node.type === Cell.type || node.type === HeaderCell.type,
  );
  const row = state.sel.head.matchingParent((node) => node.type === TableRow.type);
  if (!table || !cell || !row) return false;
  const key = keyColumn(table.node);
  return key >= 0 && key === columnOf(row.node, row.start, cell.before);
}

function columnOf(row: Plot, start: number, cell: number): number {
  let at = start;
  return row.content.findIndex((node) => {
    const here = at;
    at += node.length;
    return here === cell;
  });
}

/** Make the selected cell's column its table's row key, or stop. */
export function toggleKeyColumn(editor: Editor): boolean {
  if (!editor.editable) return false;
  const { head } = editor.state.sel;
  const table = head.matchingParent((node) => node.type === Table.type);
  const row = head.matchingParent((node) => node.type === TableRow.type);
  const cell = head.matchingParent(
    (node) => node.type === Cell.type || node.type === HeaderCell.type,
  );
  if (!table || !row || !cell) return false;
  const column = columnOf(row.node, row.start, cell.before);
  const was = keyColumn(table.node);
  const changes: ChangeSet.Change[] = [];
  let at = table.start + 1;
  cellsOf(table.node.content[0]).forEach((node, index) => {
    if (node.mark(TableKey) === true) changes.push({ from: at, remove: TableKey.of(true) });
    if (index === column && was !== column) {
      if (node.mark(TableKey) === true) changes.pop();
      else changes.push({ from: at, add: TableKey.of(true) });
    }
    at += node.length;
  });
  if (!changes.length) return false;
  editor.dispatch({ changes, userEvent: "table.key" });
  return true;
}

const syncTools = new WeakMap<globalThis.Node, () => void>();

/** The sort and filter bar over a keyed table. It outlives every change to
 * its table, so typing in the filter keeps its focus; `sync` redraws it. */
export const tableToolsWidget: Widget.Type<null> = Widget.define({
  eq: () => true,
  render(_value, editor) {
    const doc = editor.dom.ownerDocument;
    const bar = doc.createElement("div");
    bar.className = "pages-table-tools";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Sort and filter this table for you only");
    const filter = doc.createElement("input");
    filter.type = "search";
    filter.placeholder = "Filter rows";
    filter.setAttribute("aria-label", "Filter rows");
    const sort = doc.createElement("select");
    sort.setAttribute("aria-label", "Sort rows by");
    const direction = doc.createElement("button");
    direction.type = "button";
    const count = doc.createElement("span");
    count.className = "pages-table-tools-count";
    count.setAttribute("role", "status");
    bar.append(filter, sort, direction, count);

    const current = () => {
      const found = editor.nodeFromDOM(bar);
      if (!found?.node.isPlot || found.node.type !== Table.type) return null;
      const view = editor.state.field(tableViews, false)?.get(found.pos) ?? EMPTY;
      return { pos: found.pos, table: found.node as Plot, view };
    };
    const change = (next: Partial<TableView>) => {
      const now = current();
      if (now)
        editor.dispatch({
          annotations: setView.of({ table: now.pos, view: { ...now.view, ...next } }),
        });
    };
    filter.oninput = () => change({ filter: filter.value });
    direction.onclick = () => change({ descending: !current()?.view.descending });
    sort.onchange = () => {
      const now = current();
      if (!now) return;
      const column = Number(sort.value);
      let at = now.pos + 2;
      for (const cell of cellsOf(now.table.content[0]).slice(0, column)) at += cell.length;
      change({ sortCell: sort.value === "" ? null : at, descending: false });
    };
    syncTools.set(bar, () => {
      const now = current();
      if (!now) return;
      const { table, view, pos } = now;
      const names = cellsOf(table.content[0]).map(
        (cell, i) => text(cell).trim() || `Column ${i + 1}`,
      );
      const labels = ["Stored order", ...names];
      if (labels.join("\0") !== [...sort.options].map((option) => option.text).join("\0"))
        sort.replaceChildren(
          ...labels.map((label, i) => {
            const option = doc.createElement("option");
            option.value = i ? String(i - 1) : "";
            option.text = label;
            return option;
          }),
        );
      const column = headerColumn(table, pos, view.sortCell);
      sort.value = column < 0 ? "" : String(column);
      if (filter.value !== view.filter) filter.value = view.filter;
      direction.hidden = column < 0;
      direction.textContent = view.descending ? "↓" : "↑";
      direction.setAttribute(
        "aria-label",
        view.descending ? "Sorted descending" : "Sorted ascending",
      );
      const rows = Math.max(0, table.content.length - 1);
      const order = view.filter.trim() ? viewOrder(editor.state, table, pos)?.order : undefined;
      const shown = order ? order.filter((place) => place !== null).length - 1 : rows;
      const label = `${shown === rows ? "" : `${shown} of `}${rows} ${rows === 1 ? "row" : "rows"}`;
      if (count.textContent !== label) count.textContent = label;
    });
    return bar;
  },
  propagateEvent: () => false,
});

const toolsSync = Wordgard.Plugin.define((editor) => {
  const sync = () => {
    for (const bar of editor.contentDOM.querySelectorAll(".pages-table-tools"))
      syncTools.get(bar)?.();
  };
  return {
    connect: sync,
    docUpdate: sync,
    update(update) {
      if (update.transactions.some((tr) => tr.annotation(setView))) sync();
    },
  };
});

/** Only Page editors install this; comments, cards and static renders draw a
 * keyed table without the bar. */
export const keyedTableView = [tableViews, oneRowSelections, toolsSync];
