import * as A from "@automerge/automerge/slim";
import { splitGfmRow } from "./table-row-markdown.ts";
import { textPath } from "./richtext-format.ts";
import { Table, Alignment, LineBreak, PagesImage, TableKey } from "./wordgard-doc.ts";
import { blockAddresses } from "./node-addresses.ts";
import { parseInlineMarkdown } from "./markdown-inline.ts";
import { markExpand } from "./marks.ts";
import { stampSpans } from "./schema-features.ts";
import { newerContent } from "./richtext-spans.ts";
import { spendInPlaceRead } from "./insert-in-place.ts";
import { refused } from "./edit-refusals.ts";
import { blockReads } from "./block-reads.ts";

export const MAX_COLUMN_LENGTH = 1024;
import type { PageDoc } from "../types/pages.d.ts";
import type { BlockReads } from "./block-reads.ts";
import type { EditTraceEntry } from "./agent-presence.ts";
import type { Node } from "wordgard/doc";

const width = (span: A.Span) => (span.type === "text" ? span.value.length : 1);

export type TableCellInfo = {
  index: number;
  start: number;
  end: number;
  contentStart: number;
  hasMarker: boolean;
  align: string | null;
  text: string;
  displayText?: string;
  /** Whether this cell carries the table's key mark (model/keyed-tables.ts). */
  isKey: boolean;
  /** The cell in the block's decoded tree. */
  node: Node;
};
export type TableRowInfo = {
  id: string | null;
  at: number | null;
  start: number;
  end: number;
  tableIndex: number;
  rowIndex: number;
  isHeader: boolean;
  cells: TableCellInfo[];
};

/**
 * Extract table rows and their cells from a block's `blockAddresses`.
 * Rows are ordered header-first per table. When `!addresses.placed`, returns
 * empty results (no row ids are emitted for blocks with unplaced markers).
 */
export function tableRowsInBlock(
  doc: A.Doc<PageDoc>,
  blockId: string,
  addresses?: ReturnType<typeof blockAddresses>,
): { rows: TableRowInfo[]; byTable: Map<number, TableRowInfo[]> } {
  const path = textPath(blockId);
  const addr = addresses ?? blockAddresses(A.spans(doc, path));

  const rows: TableRowInfo[] = [];

  const byTable: Map<number, TableRowInfo[]> = new Map();
  if (!addr.placed) return { rows, byTable };

  // Index Wordgard top-level nodes by their wgStart so unknown-node trailing
  // paragraphs merged into addresses.nodes never shift table indices.

  const childByWgStart: Map<number, Node> = new Map();
  let wg = 0;
  for (const child of addr.tree.content) {
    childByWgStart.set(wg, child);
    wg += child.length;
  }

  const richText = String(doc.blocks[blockId].richText ?? "");
  for (let tableIndex = 0; tableIndex < addr.nodes.length; tableIndex++) {
    const nodeEntry = addr.nodes[tableIndex];
    const table = childByWgStart.get(nodeEntry.wgStart);
    if (!table?.isPlot || table.type !== Table.type) continue;
    const hasTableMarker =
      addr.map.wgToAm[nodeEntry.wgStart + 1] > nodeEntry.start && addr.opening.has(nodeEntry.start);

    const tableRows: TableRowInfo[] = [];
    let rowWg = nodeEntry.wgStart + 1;
    for (let rowIndex = 0; rowIndex < table.content.length; rowIndex++) {
      const row = table.content[rowIndex];
      if (!row.isPlot) throw Error("Expected a table row");
      const rs = addr.map.wgToAm[rowWg];
      const re = addr.map.wgToAm[rowWg + row.length];
      const hasRowMarker = addr.map.wgToAm[rowWg + 1] > rs && addr.opening.has(rs);
      // Never alias row 0's id onto the table's own id when the table lacks its own marker.
      const at = hasRowMarker && (hasTableMarker || rowIndex > 0) ? rs : null;
      const id = at === null ? null : A.getCursor(doc, path, at);

      const cells: TableCellInfo[] = [];
      let cellWg = rowWg + 1;
      for (let colIndex = 0; colIndex < row.content.length; colIndex++) {
        const cell = row.content[colIndex];
        const cs = addr.map.wgToAm[cellWg];
        const ce = addr.map.wgToAm[cellWg + cell.length];
        const hasCellMarker = addr.map.wgToAm[cellWg + 1] > cs && addr.opening.has(cs);
        const contentStart = cs + (hasCellMarker ? 1 : 0);
        const align = cell.mark(Alignment) ?? null;
        // Strip embedded object-replacement chars when reading visible header text.
        const text = visibleSlice(richText, addr.opening, contentStart, ce);
        // Keep the existing column selector in text. A preview also needs
        // breaks between words and a label for an image-only cell.
        const displayText =
          cell.isPlot && text.length !== ce - contentStart
            ? cell.content
                .map((part) => {
                  if (part.isText) return String(part.param);
                  if (part.type === LineBreak.type) return "\n";
                  if (part.type === PagesImage) return "[Image]";
                  return "[Embed]";
                })
                .join("")
            : undefined;
        cells.push({
          index: colIndex,
          start: cs,
          end: ce,
          contentStart,
          hasMarker: hasCellMarker,
          align: typeof align === "string" ? align : null,
          text,
          ...(displayText !== undefined && { displayText }),
          isKey: cell.mark(TableKey) === true,
          node: cell,
        });
        cellWg += cell.length;
      }

      const info: TableRowInfo = {
        id,
        at,
        start: rs,
        end: re,
        tableIndex,
        rowIndex,
        isHeader: rowIndex === 0,
        cells,
      };
      tableRows.push(info);
      rows.push(info);
      rowWg += row.length;
    }
    byTable.set(tableIndex, tableRows);
  }
  return { rows, byTable };
}

/**
 * Visible text inside `[start, end)`, omitting non-text markers (such as embeds
 * or hard-breaks inside a cell).
 */
function visibleSlice(
  richText: string,
  opening: ReturnType<typeof blockAddresses>["opening"],
  start: number,
  end: number,
): string {
  let out = "";
  for (let i = start; i < end; i++) {
    if (richText.charCodeAt(i) === 0xfffc || opening.has(i)) continue;
    out += richText[i];
  }
  return out;
}

/**
 * Resolve `column` (header cell visible text) on a `table-row` target.
 * Refuses over-wide ragged rows (`row.cells.length > header.cells.length`) with
 * 400 `invalid_edit_selector` (`ragged_table`), unknown columns with
 * `column_not_found`, and duplicate headers with `column_ambiguous`.
 * Short rows (`row.cells.length < header.cells.length`) return `cell: null` and
 * `padCount > 0` so callers can pad missing `[table-cell]` markers in place.
 */
export function resolveTableCell(
  doc: A.Doc<PageDoc>,
  blockId: string,
  rowTarget: { tableIndex: number; rowIndex: number },
  column: unknown,
  reads?: BlockReads,
) {
  if (typeof column !== "string" || !column.trim() || column.length > MAX_COLUMN_LENGTH)
    throw refused(
      "field_invalid",
      `column must be a non-empty string of at most ${MAX_COLUMN_LENGTH} characters`,
      "column",
    );
  const addresses = reads
    ? reads.addresses(blockId)
    : blockAddresses(A.spans(doc, textPath(blockId)));
  const { byTable } = tableRowsInBlock(doc, blockId, addresses);
  const tableRows = byTable.get(rowTarget.tableIndex);
  const header = tableRows?.[0];
  const row = tableRows?.[rowTarget.rowIndex];
  if (!header || !row)
    throw refused("node_type_mismatch", "Target does not name a table row", "node_id");
  const headerWidth = header.cells.length;
  if (row.cells.length > headerWidth)
    throw refused(
      "ragged_table",
      "This table row has more cells than the header row; repair the table with replace_nodes on the table's node_id.",
      "node_id",
    );
  const wanted = column.trim();
  let colIndex: number | undefined;
  let matchCount = 0;
  for (const cell of header.cells) {
    if (cell.text.trim() === wanted) {
      colIndex = cell.index;
      matchCount++;
    }
  }
  if (colIndex === undefined)
    throw refused(
      "column_not_found",
      `Column "${wanted}" was not found in the table header`,
      "column",
    );
  if (matchCount > 1)
    throw refused(
      "column_ambiguous",
      `Column "${wanted}" appears ${matchCount} times in the table header`,
      "column",
    );
  const cell = row.cells[colIndex] ?? null;
  return {
    colIndex,
    headerWidth,
    header,
    row,
    cell,
    padCount: Math.max(0, headerWidth - row.cells.length),
  };
}

/**
 * Build a stored block marker object matching `model/wordgard-doc.ts`.
 */
export function makeMarker(type: string, parents: string[], attrs: Record<string, unknown> = {}) {
  return {
    type: new A.ImmutableString(type),
    parents: parents.map((p) => new A.ImmutableString(p)),
    attrs: Object.fromEntries(
      Object.entries(attrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => [k, typeof v === "string" ? new A.ImmutableString(v) : v]),
    ),
    isEmbed: false,
  };
}

/**
 * Append missing empty `[table-cell]` markers to a short body row so its cell
 * count matches `header.cells.length` (the padded shape `read_page` displays).
 * Runs inside the caller's `A.change` draft.
 */
export function padShortRow(
  doc: A.Doc<PageDoc>,
  blockId: string,
  row: TableRowInfo,
  header: TableRowInfo,
  reads?: BlockReads,
) {
  const missing = header.cells.length - row.cells.length;
  if (missing <= 0) return;
  const path = textPath(blockId);
  let at = row.end;

  const spans: A.Span[] = [];
  for (let col = row.cells.length; col < header.cells.length; col++) {
    const align = header.cells[col]?.align;
    const value = makeMarker("table-cell", ["table", "table-row"], align ? { align } : {});
    A.splitBlock(doc, path, at, value);
    spans.push({ type: "block", value });
    at += 1;
  }
  const end = at;
  const present = new Set(
    A.marks(doc, path)
      .filter((mark) => mark.start < end && mark.end > row.end)
      .map((mark) => mark.name),
  );
  for (const name of present) A.unmark(doc, path, { start: row.end, end, expand: "after" }, name);
  stampSpans(doc, spans);
  reads?.wrote(blockId);
}

/**
 * Parse `markdown` as one or more GFM table body rows for a table whose header
 * has `header.cells.length` columns, returning Automerge spans ready to splice.
 */
export function parseInsertedTableRows(markdown: string, header: TableRowInfo) {
  if (typeof markdown !== "string" || !markdown.trim())
    throw refused(
      "field_invalid",
      "insert_markdown after a table row requires one or more GFM table rows like | a | b |",
      "markdown",
    );
  const rawLines = markdown.replace(/\r\n?/g, "\n").split("\n");
  // Trim leading/trailing blank lines only; a blank line between lines indicates
  // multiple Markdown blocks rather than contiguous table rows.
  let first = 0;
  let last = rawLines.length - 1;
  while (first <= last && !rawLines[first].trim()) first++;
  while (last >= first && !rawLines[last].trim()) last--;
  const lines = rawLines.slice(first, last + 1);
  if (!lines.length || lines.some((line) => !line.trim()))
    throw refused(
      "field_invalid",
      "insert_markdown after a table row takes contiguous GFM table rows with no blank lines",
      "markdown",
    );

  const expectedWidth = header.cells.length;

  const spans: A.Span[] = [];
  for (let rowIdx = 0; rowIdx < lines.length; rowIdx++) {
    const cells = splitGfmRow(lines[rowIdx]);
    if (!cells)
      throw refused(
        "field_invalid",
        "insert_markdown after a table row requires GFM table rows like | a | b | (not paragraphs, headings, or separator rows)",
        "markdown",
      );
    if (cells.length !== expectedWidth)
      throw Object.assign(
        Error(
          `Inserted row ${rowIdx + 1} has ${cells.length} ${cells.length === 1 ? "cell" : "cells"}; this table has ${expectedWidth} ${expectedWidth === 1 ? "column" : "columns"}`,
        ),
        { status: 400, code: "table_column_mismatch", editField: "markdown" },
      );
    spans.push({ type: "block", value: makeMarker("table-row", ["table"]) });
    for (let col = 0; col < expectedWidth; col++) {
      const align = header.cells[col]?.align;
      spans.push({
        type: "block",
        value: makeMarker("table-cell", ["table", "table-row"], align ? { align } : {}),
      });
      const cellSource = cells[col];
      if (cellSource) {
        const runs = parseInlineMarkdown(cellSource);
        for (const run of runs) {
          if (run.text) spans.push({ type: "text", value: run.text, marks: run.marks });
        }
      }
    }
  }
  return { spans, rowCount: lines.length };
}

/**
 * Write table rows (`spans`: row and cell markers with their text) into block
 * `key` at `start`, a row boundary, and return where they end. The new cells
 * carry exactly the marks `spans` names.
 */
export function spliceRowSpans(
  doc: A.Doc<PageDoc>,
  key: string,
  start: number,
  spans: readonly A.Span[],
): number {
  const path = textPath(key);
  let at = start;

  const runs: Array<{ at: number; length: number; marks: A.MarkSet }> = [];
  for (const span of spans) {
    if (span.type === "block") A.splitBlock(doc, path, at, span.value);
    else {
      A.splice(doc, path, at, 0, span.value);
      runs.push({ at, length: span.value.length, marks: span.marks ?? {} });
    }
    at += width(span);
  }
  const end = at;
  const present = new Set(
    A.marks(doc, path)
      .filter((mark) => mark.start < end && mark.end > start)
      .map((mark) => mark.name),
  );
  for (const name of present) A.unmark(doc, path, { start, end, expand: "after" }, name);
  for (const run of runs)
    for (const name of Object.keys(run.marks))
      if (run.marks[name] !== undefined && run.marks[name] !== null)
        A.mark(
          doc,
          path,
          {
            start: run.at,
            end: run.at + run.length,
            expand: markExpand(name) as "none" | "both" | "after" | "before",
          },
          name,
          run.marks[name],
        );
  stampSpans(doc, spans);
  return end;
}

/**
 * Insert one or more GFM table rows directly after `anchor` (`table-row` target)
 * inside `anchor.key`, preserving the table's `node_id` and every untouched
 * row's `node_id`.
 */
export function insertTableRows(
  doc: A.Doc<PageDoc>,
  anchor: { key: string; tableIndex: number; rowIndex: number; end: number },
  markdown: string,
  {
    trace,
    touched,
    budget,
    reads,
  }: {
    trace?: EditTraceEntry[];
    touched?: string[];
    budget?: { inPlace?: number };
    reads?: BlockReads;
  } = {},
) {
  const key = anchor.key;
  const r = reads ?? blockReads(doc);
  spendInPlaceRead(budget, doc, key);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This section holds content from a newer version of Pages that this version can't read, so insert_markdown can't write inside it.",
    );

  const beforeAddresses = r.addresses(key);
  const beforeTables = tableRowsInBlock(doc, key, beforeAddresses);
  const beforeRows = beforeTables.byTable.get(anchor.tableIndex);
  const header = beforeRows?.[0];
  const row = beforeRows?.[anchor.rowIndex];
  if (!header || !row)
    throw Object.assign(Error("Table row not found"), {
      code: "node_not_found",
      editField: "after_node_id",
    });
  if (row.cells.length > header.cells.length)
    throw refused(
      "ragged_table",
      "This table row has more cells than the header row; repair the table with replace_nodes on the table's node_id.",
      "after_node_id",
    );
  const beforeIds = beforeRows.map((row) => row.id);
  const { spans, rowCount } = parseInsertedTableRows(markdown, header);

  const start = row.end;
  const end = spliceRowSpans(doc, key, start, spans);
  r.wrote(key);

  const afterAddresses = r.addresses(key);
  const afterRows = tableRowsInBlock(doc, key, afterAddresses).byTable.get(anchor.tableIndex) ?? [];
  const afterIds = afterRows.map((row) => row.id);
  const fresh = afterIds.slice(anchor.rowIndex + 1, anchor.rowIndex + 1 + rowCount);
  const kept =
    afterIds.length === beforeIds.length + rowCount &&
    beforeIds.every((id, i) => afterIds[i <= anchor.rowIndex ? i : i + rowCount] === id) &&
    fresh.every((id) => id !== null && !beforeIds.includes(id));
  if (!kept)
    throw Object.assign(Error("insert_markdown changed table structure unexpectedly"), {
      status: 400,
      code: "invalid_edit_selector",
    });

  touched?.push(key);
  trace?.push({ type: "text", block_id: key, start, end });
  return {
    nodes: fresh,
    start,
    end,
  };
}

/**
 * Delete body row `first` through `last` (inclusive) in place, keeping the
 * table's `node_id` and all surviving rows' `node_id`s intact. Refuses deleting
 * the header row, mixing tables/blocks, or reversed ranges.
 */
export function deleteTableRows(
  doc: A.Doc<PageDoc>,
  op: { node_id?: unknown; through_node_id?: unknown },
  {
    first,
    last,
  }: {
    first: ReturnType<typeof import("./addresses.ts").resolveAddressFor>;
    last: ReturnType<typeof import("./addresses.ts").resolveAddressFor>;
  },
  trace?: EditTraceEntry[],
  reads?: BlockReads,
) {
  if (first.kind !== "table-row" || last.kind !== "table-row")
    throw Object.assign(Error("delete_node cannot mix a table row id with a top-level node id"), {
      status: 400,
      code: "invalid_delete",
      editField: "through_node_id",
    });
  if (first.key !== last.key || first.tableIndex !== last.tableIndex)
    throw Object.assign(
      Error(
        "delete_node deletes rows of one table: node_id and through_node_id name different tables",
      ),
      { status: 400, code: "invalid_delete", editField: "through_node_id" },
    );
  if (last.rowIndex < first.rowIndex)
    throw Object.assign(
      Error("delete_node needs through_node_id at or after node_id in the table"),
      { status: 400, code: "invalid_delete", editField: "through_node_id" },
    );
  if (first.rowIndex === 0)
    throw Object.assign(
      Error(
        "delete_node cannot delete a table's header row; delete the table's node_id to remove the whole table",
      ),
      { status: 400, code: "invalid_delete", editField: "node_id" },
    );

  const key = first.key;
  const r = reads ?? blockReads(doc);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This section holds content from a newer version of Pages that this version can't read, so delete_node can't remove a row inside it.",
    );

  const beforeRows = tableRowsInBlock(doc, key, r.addresses(key)).byTable.get(first.tableIndex);
  if (!beforeRows || !beforeRows[first.rowIndex] || !beforeRows[last.rowIndex])
    throw Object.assign(Error("Table row not found"), {
      code: "node_not_found",
      editField: "node_id",
    });

  const count = last.rowIndex - first.rowIndex + 1;
  A.splice(
    doc,
    textPath(key),
    beforeRows[first.rowIndex].start,
    beforeRows[last.rowIndex].end - beforeRows[first.rowIndex].start,
  );
  r.wrote(key);
  trace?.push({ type: "block", block_id: key, at: beforeRows[first.rowIndex].start });
  return { count };
}
