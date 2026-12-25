// Keyed tables: rows of an inline table addressed by the text of one column.
//
// A table is keyed when a cell of its first row carries the TableKey mark
// (stored as `key: true` on that cell's marker, schema feature
// `keyed-tables`). The mark names the key column; nothing else is stored, so
// a person edits the table exactly as any other. A row's key is the visible
// text of its cell in that column.
//
// The rules that make a concurrent merge deterministic:
//
// - When two header cells carry the mark, the first in the row is the key.
// - A key matches on NFC text with runs of whitespace joined, case kept.
// - Two rows with one key are both kept and both read. Neither can be
//   addressed by that key until one changes: a write refuses
//   `row_key_duplicate` and names it.
// - A row with an empty key is kept and read, and no key addresses it.
//
// Row operations (upsert_rows, patch_rows, delete_rows) name cells by header
// text and write only the characters that differ, so untouched cells, row
// markers and comment anchors keep their identity.
import * as A from "@automerge/automerge/slim";
import { addressIndex, resolveAddressFor } from "./addresses.ts";
import { blockReads } from "./block-reads.ts";
import { forOperation, refused } from "./edit-refusals.ts";
import { normalizeKey, ROW_OPS } from "./keyed-tables-shape.ts";
import { parseInlineMarkdown } from "./markdown-inline.ts";
import { isKnownMark, markExpand, updateSpansConfig } from "./marks.ts";
import { readTableCell } from "./native-read.ts";
import { orderedBlockIds } from "./order.ts";
import { replacementLiteral, textSplices } from "./replace-match.ts";
import { textPath, updateSpansExactly } from "./richtext-format.ts";
import { newerContent } from "./richtext-spans.ts";
import { stampMarks, stampSpans } from "./schema-features.ts";
import { makeMarker, padShortRow, spliceRowSpans, tableRowsInBlock } from "./table-rows.ts";

type PageDoc = import("../types/pages.d.ts").PageDoc;
type BlockReads = import("./block-reads.ts").BlockReads;
type EditTraceEntry = import("./agent-presence.ts").EditTraceEntry;
type InlineRun = import("./markdown-inline.ts").InlineRun;
type TableRowInfo = import("./table-rows.ts").TableRowInfo;
type TableCellInfo = import("./table-rows.ts").TableCellInfo;

export { ROW_OPS };
/** The most rows one operation names. The 900 KiB change limit
 * (model/limits.ts) refuses a wide batch of new rows well before this. */
export const MAX_ROWS_PER_OP = 2000;
const DEFAULT_READ_ROWS = 100;
const MAX_READ_ROWS = 2000;

export type RowOperation = {
  op?: unknown;
  node_id?: unknown;
  key?: unknown;
  rows?: unknown;
  keys?: unknown;
};
type TablePlace = { key: string; index: number };
type CellInput = { text: string; runs: InlineRun[] | null; source: string };

/** Which cell of a table's first row names its key column, or -1. */
export const keyColumnIndex = (header: TableRowInfo | undefined): number =>
  header?.cells.findIndex((cell) => cell.isKey) ?? -1;

const cellText = (cell: TableCellInfo | undefined): string => cell?.displayText ?? cell?.text ?? "";
const rowKey = (row: TableRowInfo, column: number): string =>
  normalizeKey(row.cells[column]?.text ?? "");

/** Whether a cell holds something its text alone doesn't say. */
const isRich = ({ node }: TableCellInfo): boolean =>
  node.isPlot && node.content.some((part) => !part.isText || part.marks.length > 0);

/** The rows of a table's body by key. An empty key is left out. */
function rowsByKey(rows: readonly TableRowInfo[], column: number): Map<string, TableRowInfo[]> {
  const byKey = new Map<string, TableRowInfo[]>();
  for (const row of rows.slice(1)) {
    const key = rowKey(row, column);
    if (!key) continue;
    const same = byKey.get(key);
    if (same) same.push(row);
    else byKey.set(key, [row]);
  }
  return byKey;
}

const quoted = (names: Iterable<string>): string => {
  const list = [...names];
  const shown = list.slice(0, 10).map((name) => `"${name.slice(0, 80)}"`);
  return shown.join(", ") + (list.length > shown.length ? ` and ${list.length - 10} more` : "");
};

const badField = (message: string, field: string) => refused("field_invalid", message, field);

/** A cell's new value: text as given, or inline Markdown as `{ md }`. */
function cellInput(value: unknown, column: string): CellInput {
  if (value === null) return { text: "", runs: null, source: "" };
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))
    value = String(value);
  if (typeof value === "string") {
    const text = replacementLiteral(value, "rows");
    if (/[\r\n\ufffc]/.test(text))
      throw badField(`The value for "${column}" must be one line of text`, "rows");
    return { text, runs: null, source: text };
  }
  const md = (value as { md?: unknown } | undefined)?.md;
  if (typeof md !== "string" || Object.keys(value as object).length !== 1)
    throw badField(
      `The value for "${column}" must be text, a number, true, false, null, or {"md": "inline Markdown"}`,
      "rows",
    );
  if (!md) return { text: "", runs: null, source: "" };
  const runs = parseInlineMarkdown(md);
  return { text: runs.map((run) => run.text).join(""), runs, source: md };
}

/** The key a row operation names a row by: a cell value or its text. */
const inputKey = (value: unknown, column: string): string =>
  normalizeKey(cellInput(value, column).text);

/** Header text → column index. A name on several columns maps to -1. */
function columnsByName(header: TableRowInfo): Map<string, number> {
  const columns = new Map<string, number>();
  for (const cell of header.cells) {
    const name = cell.text.trim();
    columns.set(name, columns.has(name) ? -1 : cell.index);
  }
  return columns;
}

function columnOf(columns: Map<string, number>, name: string, field: string): number {
  const index = columns.get(name.trim());
  if (index === undefined)
    throw refused(
      "column_not_found",
      `Column "${name.slice(0, 120)}" was not found in the table header. Columns: ${quoted(columns.keys())}`,
      field,
    );
  if (index < 0)
    throw refused(
      "column_ambiguous",
      `Column "${name.slice(0, 120)}" appears more than once in the table header`,
      field,
    );
  return index;
}

/** Check a row operation's own fields, before anything is read. */
export function validateRowOperation(op: RowOperation): void {
  if (typeof op.node_id !== "string")
    throw badField(
      `${String(op.op)} needs node_id, the table's id: table.node_id in a read_page rows answer`,
      "node_id",
    );
  if (op.key !== undefined && (typeof op.key !== "string" || !op.key.trim()))
    throw badField("key must be the header text of the column that identifies a row", "key");
  if (op.op === "delete_rows") {
    if (!Array.isArray(op.keys) || !op.keys.length || op.keys.length > MAX_ROWS_PER_OP)
      throw badField(`delete_rows takes 1 to ${MAX_ROWS_PER_OP} keys`, "keys");
    return;
  }
  if (!Array.isArray(op.rows) || !op.rows.length || op.rows.length > MAX_ROWS_PER_OP)
    throw badField(`${String(op.op)} takes 1 to ${MAX_ROWS_PER_OP} rows`, "rows");
  for (const [i, row] of op.rows.entries())
    if (!row || typeof row !== "object" || Array.isArray(row))
      throw badField(`rows[${i}] must be an object of column name to value`, "rows");
}

/** The rows an operation names, by key, each with its cells by header name.
 * A key named twice is refused: which write wins would depend on order. */
function namedRows(op: RowOperation, keyName: string): Map<string, Record<string, unknown>> {
  const named = new Map<string, Record<string, unknown>>();
  const add = (value: unknown, cells: Record<string, unknown>, at: string, field: string) => {
    const key = value === undefined ? "" : inputKey(value, keyName);
    if (!key) throw badField(`${at} has no value for the key column "${keyName}"`, field);
    if (named.has(key)) throw badField(`${at} repeats the key ${quoted([key])}`, field);
    named.set(key, cells);
  };
  if (op.op === "delete_rows")
    (op.keys as unknown[]).forEach((value, i) => add(value, {}, `keys[${i}]`, "keys"));
  else
    (op.rows as Record<string, unknown>[]).forEach((row, i) => {
      const names = Object.keys(row);
      const seen = new Set<string>();
      for (const name of names) {
        if (seen.has(name.trim()))
          throw badField(`rows[${i}] names the column ${quoted([name.trim()])} twice`, "rows");
        seen.add(name.trim());
      }
      const own = names.find((name) => name.trim() === keyName);
      add(own === undefined ? undefined : row[own], row, `rows[${i}]`, "rows");
    });
  return named;
}

const notKeyed = () =>
  refused(
    "table_not_keyed",
    "This table has no key column. Name one with key, the header text of the column that identifies a row.",
    "key",
  );

function tableRows(doc: A.Doc<PageDoc>, place: TablePlace, reads: BlockReads): TableRowInfo[] {
  const rows = tableRowsInBlock(doc, place.key, reads.addresses(place.key)).byTable.get(
    place.index,
  );
  if (!rows?.length)
    throw refused("node_type_mismatch", "node_id does not name a table", "node_id");
  return rows;
}

/** Mark column `name` as the key of an unkeyed table, in its header marker. */
function setKeyColumn(
  doc: A.Doc<PageDoc>,
  place: TablePlace,
  header: TableRowInfo,
  name: string,
  reads: BlockReads,
): void {
  const cell = header.cells[columnOf(columnsByName(header), name, "key")];
  if (!cell.hasMarker) throw refused("node_type_mismatch", "This header cell has no marker", "key");
  const spans = [...reads.spans(place.key)];
  let at = 0;
  const index = spans.findIndex((span) => {
    const here = at;
    at += span.type === "text" ? span.value.length : 1;
    return here === cell.start && span.type === "block";
  });
  const marker = spans[index];
  if (marker?.type !== "block") throw Error("The key column's header cell has no marker");
  const attrs = { ...(marker.value.attrs as Record<string, A.MaterializeValue>), key: true };
  spans[index] = { type: "block", value: { ...marker.value, attrs } };
  updateSpansExactly(doc, textPath(place.key), spans, updateSpansConfig);
  stampSpans(doc, [spans[index]]);
  reads.wrote(place.key);
}

type CellWrite = {
  /** Where the cell's content starts and ends before any write. */
  start: number;
  end: number;
  input: CellInput;
  splices: ReturnType<typeof textSplices>["splices"];
};

const overlaps = (mark: A.Mark, start: number, end: number) => mark.start < end && mark.end > start;

/**
 * Write cells of existing rows, last first so each write's offsets hold.
 *
 * Text the old and new value share stays in place. New text takes the
 * formatting that covered the whole cell or that it lands inside. A changed
 * cell loses its links: a new value rarely belongs to the old one's address.
 * A `{ md }` value sets the cell's formatting to what it wrote.
 */
function writeCells(doc: A.Doc<PageDoc>, key: string, writes: CellWrite[]): void {
  if (!writes.length) return;
  const path = textPath(key);
  writes.sort((a, b) => a.start - b.start);
  const before = A.marks(doc, path);
  for (const { start, splices } of [...writes].reverse())
    for (const splice of [...splices].reverse())
      A.splice(doc, path, start + splice.at, splice.remove, splice.insert);

  const after = A.marks(doc, path);
  const written = new Set<string>();
  let shift = 0;
  for (const { start, end, input, splices } of writes) {
    const old = before.filter((mark) => overlaps(mark, start, end));
    const cellStart = start + shift;
    if (input.runs) {
      const cellEnd = cellStart + input.text.length;
      for (const name of new Set(
        after.filter((mark) => overlaps(mark, cellStart, cellEnd)).map((mark) => mark.name),
      ))
        if (isKnownMark(name))
          A.unmark(doc, path, { start: cellStart, end: cellEnd, expand: "none" }, name);
      let at = cellStart;
      for (const run of input.runs) {
        for (const [name, value] of Object.entries(run.marks)) {
          A.mark(
            doc,
            path,
            { start: at, end: at + run.text.length, expand: markExpand(name) },
            name,
            value,
          );
          written.add(name);
        }
        at += run.text.length;
      }
    }
    if (!input.runs && old.some((mark) => mark.name === "link") && input.text)
      A.unmark(
        doc,
        path,
        { start: cellStart, end: cellStart + input.text.length, expand: "none" },
        "link",
      );
    for (const splice of splices) {
      const at = start + splice.at;
      if (!input.runs && splice.insert) {
        const from = at + shift,
          to = from + splice.insert.length;
        const keep = old.filter(
          (mark) =>
            mark.name !== "link" &&
            ((mark.start <= start && mark.end >= end) ||
              (splice.remove
                ? mark.start <= at && mark.end >= at + splice.remove
                : mark.start < at && mark.end > at)),
        );
        const range = { start: from, end: to };
        for (const mark of after.filter((mark) => overlaps(mark, from, to)))
          if (!keep.some((kept) => kept.name === mark.name && kept.value === mark.value))
            A.unmark(doc, path, { ...range, expand: "none" }, mark.name);
        for (const mark of keep)
          if (
            !after.some(
              (now) =>
                now.name === mark.name &&
                now.value === mark.value &&
                now.start <= from &&
                now.end >= to,
            )
          )
            A.mark(doc, path, { ...range, expand: markExpand(mark.name) }, mark.name, mark.value);
      }
      shift += splice.insert.length - splice.remove;
    }
  }
  stampMarks(doc, written);
}

/** What a read shows for a cell: its text, or its Markdown when formatted. */
const shownValue = (cell: TableCellInfo | undefined) =>
  cell && isRich(cell) ? `md:${readTableCell(cell.node)}` : cellText(cell);

/** Whether writing `input` to `cell` would change nothing. */
const holds = (cell: TableCellInfo, input: CellInput): boolean =>
  input.runs
    ? readTableCell(cell.node) === input.source ||
      (!isRich(cell) &&
        cellText(cell) === input.text &&
        input.runs.every((run) => !Object.keys(run.marks).length))
    : cellText(cell) === input.text;

/** The write that gives `cell` the value `input`, or null when it holds it. */
function cellWrite(cell: TableCellInfo, input: CellInput, where: () => string): CellWrite | null {
  if (holds(cell, input)) return null;
  if (cell.displayText !== undefined && cell.text.length !== cell.end - cell.contentStart)
    throw refused(
      "node_type_mismatch",
      `${where()} holds an image, line break or other inline object; edit its text with match_text or rewrite the table with replace_nodes.`,
      "rows",
    );
  return {
    start: cell.contentStart,
    end: cell.end,
    input,
    splices: textSplices(cell.text, input.text).splices,
  };
}

/** The spans of a new row with `cells` by column. */
function newRowSpans(header: TableRowInfo, cells: Map<number, CellInput>): A.Span[] {
  const spans: A.Span[] = [{ type: "block", value: makeMarker("table-row", ["table"]) }];
  for (const column of header.cells) {
    const { align } = column;
    spans.push({
      type: "block",
      value: makeMarker("table-cell", ["table", "table-row"], align ? { align } : {}),
    });
    const input = cells.get(column.index);
    if (!input?.text) continue;
    if (!input.runs) spans.push({ type: "text", value: input.text, marks: {} });
    else
      for (const run of input.runs)
        if (run.text) spans.push({ type: "text", value: run.text, marks: run.marks });
  }
  return spans;
}

/**
 * Apply one row operation to the table `place` names.
 *
 * - upsert_rows writes the columns each row names, and adds a row after the
 *   table's last one for a key the table doesn't hold.
 * - patch_rows does the same for rows the table holds, and refuses the batch
 *   with `row_not_found` when it doesn't hold one.
 * - delete_rows removes rows. A key the table doesn't hold is listed in the
 *   result's `missing`, so a repeat is harmless.
 *
 * A row is found by its key as the table is now. `guardRowEdits` has already
 * refused a request made against rows that changed since it read them.
 */
export function editTableRows(
  doc: A.Doc<PageDoc>,
  op: RowOperation,
  place: TablePlace,
  { reads, trace }: { reads: BlockReads; trace?: EditTraceEntry[] },
) {
  const decoded = reads.decoded(place.key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This section holds content from a newer version of Pages that this version can't read, so its table rows can't be edited.",
    );
  let rows = tableRows(doc, place, reads);
  if (keyColumnIndex(rows[0]) < 0) {
    // A patch or delete names rows a keyed table holds; only an upsert keys one.
    if (op.key === undefined || op.op !== "upsert_rows") throw notKeyed();
    setKeyColumn(doc, place, rows[0], String(op.key), reads);
    rows = tableRows(doc, place, reads);
  }
  const keyColumn = keyColumnIndex(rows[0]);
  const keyName = rows[0].cells[keyColumn].text.trim();
  if (op.key !== undefined && String(op.key).trim() !== keyName)
    throw badField(`This table's key column is "${keyName}"`, "key");

  const named = namedRows(op, keyName);
  const byKey = rowsByKey(rows, keyColumn);
  const repeated = [...named.keys()].filter((key) => (byKey.get(key)?.length ?? 0) > 1);
  if (repeated.length)
    throw refused(
      "row_key_duplicate",
      `Several rows have the key ${quoted(repeated)}. Give each row its own key, by node_id, before editing them by key.`,
      op.op === "delete_rows" ? "keys" : "rows",
    );
  const missing = [...named.keys()].filter((key) => !byKey.has(key));

  if (op.op === "delete_rows") {
    const gone = [...named.keys()]
      .flatMap((key) => byKey.get(key) ?? [])
      .sort((a, b) => b.start - a.start);
    for (const row of gone) A.splice(doc, textPath(place.key), row.start, row.end - row.start);
    if (gone.length) {
      reads.wrote(place.key);
      trace?.push({ type: "block", block_id: place.key, at: gone.at(-1)!.start });
    }
    return {
      op: "delete_rows" as const,
      node_id: op.node_id,
      deleted: gone.length,
      ...(missing.length && { missing }),
    };
  }

  if (op.op === "patch_rows" && missing.length)
    throw refused(
      "row_not_found",
      `No row has the key ${quoted(missing)}. Use upsert_rows to add it.`,
      "rows",
    );

  const columns = columnsByName(rows[0]);
  const inputs = new Map(
    [...named].map(([key, cells]) => [
      key,
      new Map(
        Object.entries(cells).map(([name, value]) => [
          columnOf(columns, name, "rows"),
          cellInput(value, name),
        ]),
      ),
    ]),
  );
  // A row a merge left short gets its missing cells before any cell is
  // written, last row first, and the table is read again.
  const short = [...inputs].flatMap(([key, cells]) => {
    const row = byKey.get(key)?.[0];
    if (!row) return [];
    if (row.cells.length > rows[0].cells.length)
      throw refused(
        "ragged_table",
        `The row ${quoted([key])} has more cells than the header row; repair the table with replace_nodes on the table's node_id.`,
        "node_id",
      );
    return [...cells.keys()].some((column) => !row.cells[column]) ? [row] : [];
  });
  if (short.length) {
    for (const row of short.sort((a, b) => b.start - a.start))
      padShortRow(doc, place.key, row, rows[0]);
    reads.wrote(place.key);
    rows = tableRows(doc, place, reads);
  }
  const live = short.length ? rowsByKey(rows, keyColumn) : byKey;

  const added = missing.flatMap((key) => newRowSpans(rows[0], inputs.get(key)!));
  const writes: CellWrite[] = [];
  let updated = 0;
  for (const [key, cells] of inputs) {
    const row = live.get(key)?.[0];
    if (!row) continue;
    const own = [...cells].flatMap(([column, input]) => {
      // The key matched. Writing it again would undo a person's own spelling.
      if (column === keyColumn && !input.runs) return [];
      const cell = row.cells[column];
      const write = cellWrite(
        cell,
        input,
        () => `"${rows[0].cells[column].text.trim()}" of row ${quoted([key])}`,
      );
      return write ? [write] : [];
    });
    if (own.length) updated++;
    writes.push(...own);
  }
  // New rows go in first: they sit after every cell written below.
  const last = rows.at(-1)!;
  if (added.length) {
    const end = spliceRowSpans(doc, place.key, last.end, added);
    trace?.push({ type: "text", block_id: place.key, start: last.end, end });
  }
  writeCells(doc, place.key, writes);
  if (writes.length && !added.length) {
    const [first] = writes;
    trace?.push({
      type: "text",
      block_id: place.key,
      start: first.start,
      end: first.start + first.input.text.length,
    });
  }
  // Every block this operation wrote is reported, padding included.
  if (added.length || writes.length) reads.wrote(place.key);
  return {
    op: op.op as "upsert_rows" | "patch_rows",
    node_id: op.node_id,
    updated,
    ...(op.op === "upsert_rows" && { inserted: missing.length }),
    unchanged: named.size - missing.length - updated,
  };
}

type RowConflict = { node_id: unknown; reason: string; key?: string; column?: string };

function conflict(currentHeads: A.Heads, conflicts: RowConflict[]): never {
  throw Object.assign(
    Error(
      "Rows this edit names changed since this revision, so nothing was applied. Read those rows again with read_page rows before writing them",
    ),
    { status: 409, code: "edit_conflict", details: { current_heads: currentHeads, conflicts } },
  );
}

const placeOf = (
  doc: A.Doc<PageDoc>,
  index: ReturnType<typeof addressIndex>,
  op: RowOperation,
): TablePlace | null => {
  try {
    const found = resolveAddressFor(index, doc, op.node_id, {
      op: String(op.op),
      field: "node_id",
      kinds: ["node"] as const,
    });
    return found.kind === "node" ? { key: found.key, index: found.index } : null;
  } catch (error) {
    const refusal = error as { code?: unknown; editReason?: unknown };
    if (refusal.code === "node_not_found" || refusal.code === "wrong_address_kind") return null;
    throw error;
  }
};

/**
 * Check a batch's row operations, which read `base`, against `current`, the
 * Page now. They depend on the rows and columns they name and on nothing
 * else, so prose and other rows may change freely. Returns false when a table the operations
 * name wasn't in `base`: page scope decides that request.
 *
 * Throws edit_conflict, naming each row, when since `base`:
 *
 * - the table went (`table_deleted`) or its key moved (`key_column_changed`);
 * - a row's key was changed (`row_key_changed`) or the row was deleted
 *   (`row_deleted`), where an upsert would otherwise add a second copy;
 * - a cell the operation writes got another value or other formatting
 *   (`cell_changed`), or any cell of a row it deletes did.
 *
 * A cell that already holds the value the operation writes is no conflict.
 */
export function guardRowEdits(
  current: A.Doc<PageDoc>,
  base: A.Doc<PageDoc>,
  operations: readonly RowOperation[],
): boolean {
  const now = { doc: current, reads: blockReads(current) };
  const was = { doc: base, reads: blockReads(base) };
  const nowIndex = addressIndex(current, now.reads);
  const wasIndex = addressIndex(base, was.reads);
  const conflicts: RowConflict[] = [];
  const check = (op: RowOperation): boolean => {
    validateRowOperation(op);
    const { node_id } = op;
    const wasPlace = placeOf(base, wasIndex, op);
    if (!wasPlace) return false;
    const nowPlace = placeOf(current, nowIndex, op);
    if (!nowPlace) {
      conflicts.push({ node_id, reason: "table_deleted" });
      return true;
    }
    const wasRows = tableRows(base, wasPlace, was.reads);
    const nowRows = tableRows(current, nowPlace, now.reads);
    const keyOf = (rows: TableRowInfo[]) => {
      const marked = keyColumnIndex(rows[0]);
      return marked >= 0 || op.key === undefined
        ? marked
        : (columnsByName(rows[0]).get(String(op.key).trim()) ?? -1);
    };
    const wasKey = keyOf(wasRows),
      nowKey = keyOf(nowRows);
    // Neither names a key column: the operation itself refuses that.
    if (wasKey < 0 && nowKey < 0) return true;
    const cellId = (doc: A.Doc<PageDoc>, place: TablePlace, cell: TableCellInfo | undefined) =>
      cell?.hasMarker ? A.getCursor(doc, textPath(place.key), cell.start) : null;
    const wasHeader = wasRows[0].cells,
      nowHeader = nowRows[0].cells;
    if (
      wasKey < 0 ||
      nowKey < 0 ||
      cellId(base, wasPlace, wasHeader[wasKey]) !== cellId(current, nowPlace, nowHeader[nowKey])
    ) {
      conflicts.push({ node_id, reason: "key_column_changed" });
      return true;
    }
    const wasColumns = columnsByName(wasRows[0]),
      nowColumns = columnsByName(nowRows[0]);
    const wasByKey = rowsByKey(wasRows, wasKey),
      nowByKey = rowsByKey(nowRows, nowKey);
    const nowById = new Map(nowRows.map((row) => [row.id, row]));
    for (const [key, cells] of namedRows(op, nowHeader[nowKey].text.trim())) {
      const before = wasByKey.get(key)?.[0],
        after = nowByKey.get(key)?.[0];
      if (before && !after) {
        const moved = before.id !== null && nowById.has(before.id);
        if (moved) conflicts.push({ node_id, reason: "row_key_changed", key });
        else if (op.op !== "delete_rows") conflicts.push({ node_id, reason: "row_deleted", key });
        continue;
      }
      if (!after) continue;
      if (op.op === "delete_rows") {
        const changed = after.cells.find(
          (cell, i) => shownValue(cell) !== shownValue(before?.cells[i]),
        );
        if (changed)
          conflicts.push({
            node_id,
            reason: "cell_changed",
            key,
            column: nowHeader[changed.index]?.text.trim() ?? "",
          });
        continue;
      }
      for (const [name, value] of Object.entries(cells)) {
        const column = nowColumns.get(name.trim());
        // The operation refuses a column it can't find by name.
        if (column === undefined || column < 0) continue;
        const input = cellInput(value, name);
        // Literal text names the row by its key and never rewrites it.
        if (column === nowKey && !input.runs) continue;
        const cell = after.cells[column];
        const old = wasColumns.get(name.trim());
        const had = before && old !== undefined ? shownValue(before.cells[old]) : "";
        if (shownValue(cell) !== had && !(cell ? holds(cell, input) : !input.text))
          conflicts.push({ node_id, reason: "cell_changed", key, column: name.trim() });
      }
    }
    return true;
  };
  for (const [index, op] of operations.entries())
    if (ROW_OPS.has(op.op) && !forOperation(index, op, () => check(op))) return false;
  if (conflicts.length) conflict(A.getHeads(current), conflicts);
  return true;
}

export type RowsSelector = {
  node_id?: unknown;
  where?: unknown;
  columns?: unknown;
  offset?: unknown;
  limit?: unknown;
};

const badRead = (message: string) =>
  Object.assign(Error(message), { status: 400, code: "invalid_read_selector" });
const noTarget = (message: string) =>
  Object.assign(Error(message), { status: 404, code: "read_target_not_found" });

const readInteger = (value: unknown, fallback: number, min: number, max: number, name: string) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
    throw badRead(`rows.${name} must be an integer from ${min} to ${max}`);
  return value as number;
};

const keyTitle = ([header]: TableRowInfo[]) => header.cells[keyColumnIndex(header)].text.trim();

/** Every keyed table of the Page, in document order. */
function keyedTables(doc: A.Doc<PageDoc>, reads: BlockReads) {
  return orderedBlockIds(doc).flatMap((key) => {
    // Most blocks hold no table, and the marker scan is far cheaper than a
    // decode.
    if (
      !reads
        .runs(key)
        .some(
          (run) =>
            run.type === "block" &&
            (run.value.attrs as { key?: unknown } | undefined)?.key === true,
        )
    )
      return [];
    const ids = reads.nodeIds(key);
    return [...tableRowsInBlock(doc, key, reads.addresses(key)).byTable].flatMap(([index, rows]) =>
      keyColumnIndex(rows[0]) < 0 ? [] : [{ id: ids[index]?.id ?? null, rows }],
    );
  });
}

/**
 * The rows of a keyed table a read asks for, as objects of header name to
 * value. An empty cell is left out. A value is the cell's text, or
 * `{ md }`, its inline Markdown, when the cell is formatted or holds an
 * image; writing back either form of an unchanged cell changes nothing.
 *
 * `where` maps a header name to the text a row's cell must equal, or a list
 * of texts it may equal, with null for an empty cell. `repair` lists the returned rows whose key is
 * empty or shared, or that are wider than the header: the row's place in
 * `rows` and the `node_id` it can be fixed by.
 * The read stops before `maxBytes` and says where to continue.
 */
export function readKeyedRows(doc: A.Doc<PageDoc>, selector: unknown, maxBytes: number) {
  if (!selector || typeof selector !== "object" || Array.isArray(selector))
    throw badRead("rows must be an object, such as {node_id, where, limit}");
  const args = selector as RowsSelector;
  const unknown = Object.keys(args).find(
    (name) => !["node_id", "where", "columns", "offset", "limit"].includes(name),
  );
  if (unknown) throw badRead(`rows does not take ${unknown.slice(0, 64)}`);
  const offset = readInteger(args.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
  const limit = readInteger(args.limit, DEFAULT_READ_ROWS, 1, MAX_READ_ROWS, "limit");
  const tables = keyedTables(doc, blockReads(doc));
  const named =
    args.node_id === undefined ? tables : tables.filter((table) => table.id === args.node_id);
  if (named.length !== 1) {
    const listed = tables
      .slice(0, 10)
      .map((table) => `${table.id} (key ${quoted([keyTitle(table.rows)])})`)
      .join(", ");
    throw noTarget(
      !tables.length
        ? "This Page has no keyed table. A person or upsert_rows with key makes a table keyed."
        : args.node_id !== undefined
          ? `rows.node_id does not name a keyed table. This Page's keyed tables: ${listed}`
          : `This Page has ${tables.length} keyed tables; name one with rows.node_id: ${listed}`,
    );
  }
  const [{ id, rows }] = named;
  const header = rows[0];
  const keyColumn = keyColumnIndex(header);
  const names = header.cells.map((cell) => cell.text.trim());
  const byName = columnsByName(header);
  const columnFor = (name: unknown, field: string) => {
    const index = typeof name === "string" ? byName.get(name.trim()) : undefined;
    if (index === undefined || index < 0)
      throw badRead(
        `rows.${field} names ${typeof name === "string" ? quoted([name]) : `a ${typeof name}`}, which is not one column of this table. Columns: ${quoted(names)}`,
      );
    return index;
  };
  const { where, columns } = args;
  if (where !== undefined && (!where || typeof where !== "object" || Array.isArray(where)))
    throw badRead("rows.where must map a column name to a value or a list of values");
  if (columns !== undefined && !Array.isArray(columns))
    throw badRead("rows.columns must be a list of column names");
  const filters = Object.entries((where as Record<string, unknown> | undefined) ?? {}).map(
    ([name, value]) => ({
      column: columnFor(name, "where"),
      wanted: new Set(
        (Array.isArray(value) ? value : [value]).map((each) => {
          if (each !== null && !["string", "number", "boolean"].includes(typeof each))
            throw badRead("rows.where takes text, numbers, true, false, null, or a list of them");
          return each === null ? "" : normalizeKey(String(each));
        }),
      ),
    }),
  );
  const shown = columns
    ? [...new Set([keyColumn, ...columns.map((name) => columnFor(name, "columns"))])]
    : names.map((_, index) => index);
  // Columns that share a header name can't share a property.
  const properties: string[] = [];
  const taken = new Set(names);
  names.forEach((name, index) => {
    let property = name;
    if (byName.get(name) !== index)
      for (let n = index + 1; taken.has(property); n += names.length) property = `${name}#${n}`;
    taken.add(property);
    properties.push(property);
  });
  const byKey = rowsByKey(rows, keyColumn);
  const matches = rows
    .slice(1)
    .filter((row) =>
      filters.every(({ column, wanted }) => wanted.has(normalizeKey(cellText(row.cells[column])))),
    );
  const encoder = new TextEncoder();
  const out: Record<string, unknown>[] = [];
  const repair: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const row of matches.slice(offset, offset + limit)) {
    const key = rowKey(row, keyColumn);
    // fromEntries defines each property, so a column may be named __proto__.
    const entry = Object.fromEntries(
      shown.flatMap((index) => {
        const cell = row.cells[index];
        const text = cellText(cell);
        if (!cell || (!text && !isRich(cell))) return [];
        return [[properties[index], isRich(cell) ? { md: readTableCell(cell.node) } : text]];
      }),
    );
    // Every property of a row is a column, so what a row needs fixed is listed beside the rows.
    const extra = row.cells.slice(header.cells.length).map(cellText);
    const reason = !key
      ? "empty_key"
      : (byKey.get(key)?.length ?? 0) > 1
        ? "duplicate_key"
        : extra.length
          ? "extra_cells"
          : undefined;
    const problem = reason && {
      row: out.length,
      node_id: row.id,
      reason,
      ...(extra.length && { extra_cells: extra }),
    };
    bytes += encoder.encode(JSON.stringify([entry, problem])).byteLength;
    if (out.length && bytes > maxBytes) break;
    out.push(entry);
    if (problem) repair.push(problem);
  }
  const next = offset + out.length;
  const duplicates = [...byKey].filter(([, same]) => same.length > 1).map(([key]) => key);
  const unkeyed = rows.slice(1).filter((row) => !rowKey(row, keyColumn)).length;
  return {
    node_id: id,
    key: names[keyColumn],
    columns: names,
    total: rows.length - 1,
    matched: matches.length,
    rows: out,
    ...(next < matches.length && { next_offset: next }),
    ...(repair.length && { repair }),
    ...(duplicates.length && { duplicate_keys: duplicates.slice(0, 100) }),
    ...(unkeyed && { rows_without_key: unkeyed }),
  };
}
