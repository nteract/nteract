import { blockReads, type BlockReads } from "./block-reads.ts";
import { tableRowsInBlock, type TableRowInfo } from "./table-rows.ts";
import type { PageDoc } from "../types/pages.d.ts";

// Bound the additional context independently of the size of the table. Keep
// the selected column in view, even near the right edge of a very wide row.
const MAX_ROWS = 8,
  MAX_COLUMNS = 12,
  MAX_TEXT = 128;

type Row = { row: number; row_id: string | null; cells: string[] };
export type TableContext = Row & {
  selection: "text" | "cells";
  column: number;
  header: string | null;
  cell: string;
  headers: string[];
  row_count: number;
  column_count: number;
  column_start: number;
  rows?: Row[];
  truncated?: true;
};

function preview(
  rows: TableRowInfo[],
  first: number,
  last: number,
  left: number,
  right: number,
  cells: boolean,
) {
  const start = Math.min(left, Math.max(0, right - MAX_COLUMNS + 1));
  const stop = start + MAX_COLUMNS;
  let truncated = start > 0 || last - first + 1 > MAX_ROWS;
  const clip = (text: string) => {
    if (text.length <= MAX_TEXT) return text;
    truncated = true;
    return text.slice(0, MAX_TEXT - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  };
  const values = (row: TableRowInfo) => {
    if (row.cells.length > stop) truncated = true;
    return row.cells.slice(start, stop).map((cell) => clip(cell.text));
  };
  const headers = values(rows[0]);
  const selected = rows.slice(first, Math.min(last + 1, first + MAX_ROWS)).map((row) => ({
    row: row.rowIndex,
    row_id: row.id,
    cells: values(row),
  }));
  const table: TableContext = {
    ...selected[0],
    selection: cells ? "cells" : "text",
    column: left,
    column_start: start,
    row_count: last - first + 1,
    column_count: right - left + 1,
    header: headers[left - start] ?? null,
    cell: selected[0].cells[left - start],
    headers,
    ...(first !== last && { rows: selected }),
    ...(truncated && { truncated: true }),
  };
  return table;
}

/** Per read, share the same decoded addresses and row ids across threads.
 * Text passages must fit inside one cell. A cell selection instead names two
 * actual cell markers, even if the cells are empty or their text changes. */
export function commentTables(page: PageDoc, reads: BlockReads = blockReads(page)) {
  const cache = new Map<string, ReturnType<typeof tableRowsInBlock>>();
  return (key: string, from: number, to: number, cells: boolean) => {
    let index = cache.get(key);
    if (!index) {
      try {
        index = tableRowsInBlock(page, key, reads.addresses(key));
      } catch {
        // An unplaced or newer block can still have a readable passage.
        index = { rows: [], byTable: new Map() };
      }
      cache.set(key, index);
    }
    const locate = (offset: number) => {
      const row = index.rows.find((row) => row.start <= offset && offset < row.end);
      const cell = row?.cells.find((cell) =>
        cells
          ? cell.hasMarker && cell.start === offset
          : cell.contentStart <= offset && offset < cell.end,
      );
      return row && cell ? { row, cell } : null;
    };
    const a = locate(from),
      b = locate(to - 1);
    if (!a || !b || a.row.tableIndex !== b.row.tableIndex || (!cells && a.cell !== b.cell))
      return null;
    const rows = index.byTable.get(a.row.tableIndex)!;
    const first = a.row.rowIndex,
      last = b.row.rowIndex,
      left = a.cell.index,
      right = b.cell.index;
    if (last < first || right < left) return null;
    const table = preview(rows, first, last, left, right, cells);
    return { table, rows, first, last, left, right };
  };
}

export function selectedCellText(table: TableContext): string {
  const start = table.column - table.column_start;
  const lines = (table.rows ?? [table]).map((row) =>
    row.cells
      .slice(start, start + table.column_count)
      .map((text) => text || "(empty)")
      .join(" | "),
  );
  if (lines.length < table.row_count || table.column_count > MAX_COLUMNS) lines.push("…");
  return lines.join("\n");
}

/** A bounded label for the inbox snapshot. The Page read has the live cells. */
export function tableCommentPreview(table: TableContext, text: string) {
  const clip = (s: string) =>
    s.length <= 40 ? s : s.slice(0, 39).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  const label =
    table.row === 0
      ? "Header"
      : (table.column_start === 0 && table.column > 0 && table.cells[0]) || `Row ${table.row}`;
  const start = table.column - table.column_start;
  const headers = table.headers.slice(start, start + table.column_count).join(" | ");
  const column = headers || `Column ${table.column + 1}`;
  const size =
    table.row_count * table.column_count > 1 ? ` (${table.row_count}×${table.column_count})` : "";
  const value = !size && table.cell && table.cell !== text ? `${text} (${table.cell})` : text;
  return `${clip(label)} · ${clip(column)}${size} — ${value}`;
}
