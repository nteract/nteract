import { ChangeSet, Plot, Slice } from "wordgard/doc";
import { GardSelection } from "wordgard/state";
import { KeyBinding, Decoration, Wordgard as WordgardView } from "wordgard/editor";
import { addRow } from "wordgard/table";
import { Table, TableRow, Cell, HeaderCell } from "wordgard/types";
import { Alignment } from "./wordgard-model.ts";
import { validAlignment } from "../model/node-registry.ts";

export type PosPlot = import("wordgard/doc").Pos.Plot;
export type GardState = import("wordgard/state").GardState;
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

// Header appearance follows the first row without replacing shared cell markers.
// Concurrent row insertion must never turn the same retained header text into
// two independently authored replacement cells.
export const tablePresentation = Decoration.Point.source.of((state) => {
  const entries: [Decoration.Point, number][] = [];
  state.doc.iterate((node, position) => {
    if (node.type !== Table.type || !node.isPlot) return;
    let rowPos = position + 1;
    node.content.forEach((row, index) => {
      if (row.isPlot) {
        let cellPos = rowPos + 1;
        for (const cell of row.content) {
          const align = cell.mark(Alignment);

          const attrs: Record<string, string> = {
            role: index === 0 ? "columnheader" : "cell",
            "data-table-header": String(index === 0),
          };
          if (validAlignment(align)) attrs.style = `text-align: ${align}`;
          entries.push([Decoration.Point.attributes(attrs), cellPos]);
          cellPos += cell.length;
        }
      }
      rowPos += row.length;
    });
    return false;
  });
  return Decoration.Point.set(entries);
});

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
  const { from, to } = editor.state.selection.replacementRange;
  const changes = ChangeSet.create(editor.state.doc, { from, to, insert: [table], fit: true });
  const position = changes.findInserted((tag) => tag.type === Table.type);
  editor.dispatch({
    changes,
    selection: (cx) => GardSelection.near(cx, position == null ? from : position + 3, 1),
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
  const index = positions.indexOf(cell.before);
  if (index < 0) return false;
  const next = positions[index + direction];
  if (next !== undefined) {
    editor.dispatch({ selection: GardSelection.cursor(next + 1) });
    return true;
  }
  if (direction < 0) return false;
  const append = addRow({ state: editor.state }, "after");
  if (!append) return false;
  editor.dispatch(append);
  const updated = selectedTable(editor.state);
  if (!updated) return false;
  const last = updated.node.content.at(-1);
  if (!last) return false;
  editor.dispatch({ selection: GardSelection.cursor(updated.after - last.length + 1) });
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
