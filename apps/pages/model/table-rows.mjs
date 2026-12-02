// @ts-check
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.mjs";
import { Table, Alignment } from "./wordgard-doc.mjs";
import { blockAddresses } from "./node-addresses.mjs";
import { parseInlineMarkdown } from "./markdown-inline.mjs";
import { markExpand } from "./marks.mjs";
import { stampSpans } from "./schema-features.mjs";
import { newerContent } from "./richtext-spans.mjs";
import { spendInPlaceRead } from "./insert-in-place.mjs";
import { refused } from "./edit-refusals.mjs";
import { blockReads } from "./block-reads.mjs";

const MAX_COLUMN_LENGTH = 1024;
const width = (/** @type {{ type: string; value: any }} */ span) =>
  span.type === "text" ? span.value.length : 1;

/**
 * @typedef {{
 *   index: number;
 *   start: number;
 *   end: number;
 *   contentStart: number;
 *   hasMarker: boolean;
 *   align: string | null;
 *   text: string;
 * }} TableCellInfo
 *
 * @typedef {{
 *   id: string | null;
 *   at: number | null;
 *   start: number;
 *   end: number;
 *   tableIndex: number;
 *   rowIndex: number;
 *   isHeader: boolean;
 *   cells: TableCellInfo[];
 * }} TableRowInfo
 */

/**
 * Extract table rows and their cells from a block's `blockAddresses`.
 * Rows are ordered header-first per table. When `!addresses.placed`, returns
 * empty results (no row ids are emitted for blocks with unplaced markers).
 * @param {any} doc
 * @param {string} blockId
 * @param {any} [addresses]
 * @returns {{ rows: TableRowInfo[]; byTable: Map<number, TableRowInfo[]> }}
 */
export function tableRowsInBlock(doc, blockId, addresses) {
  const path = textPath(blockId);
  const addr = addresses ?? blockAddresses(A.spans(doc, path));
  /** @type {TableRowInfo[]} */
  const rows = [];
  /** @type {Map<number, TableRowInfo[]>} */
  const byTable = new Map();
  if (!addr.placed) return { rows, byTable };

  // Index Wordgard top-level nodes by their wgStart so unknown-node trailing
  // paragraphs merged into addresses.nodes never shift table indices.
  /** @type {Map<number, any>} */
  const childByWgStart = new Map();
  let wg = 0;
  for (const child of addr.tree.content) {
    childByWgStart.set(wg, child);
    wg += child.length;
  }

  const richText = String(doc.blocks[blockId].richText ?? "");
  for (let tableIndex = 0; tableIndex < addr.nodes.length; tableIndex++) {
    const nodeEntry = addr.nodes[tableIndex];
    const table = childByWgStart.get(nodeEntry.wgStart);
    if (!table || table.type !== Table.type) continue;
    const hasTableMarker =
      addr.map.wgToAm[nodeEntry.wgStart + 1] > nodeEntry.start && addr.opening.has(nodeEntry.start);
    /** @type {TableRowInfo[]} */
    const tableRows = [];
    let rowWg = nodeEntry.wgStart + 1;
    for (let rowIndex = 0; rowIndex < table.content.length; rowIndex++) {
      const row = table.content[rowIndex];
      const rs = addr.map.wgToAm[rowWg];
      const re = addr.map.wgToAm[rowWg + row.length];
      const hasRowMarker = addr.map.wgToAm[rowWg + 1] > rs && addr.opening.has(rs);
      // Never alias row 0's id onto the table's own id when the table lacks its own marker.
      const at = hasRowMarker && (hasTableMarker || rowIndex > 0) ? rs : null;
      const id = at === null ? null : A.getCursor(doc, path, at);
      /** @type {TableCellInfo[]} */
      const cells = [];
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
        cells.push({
          index: colIndex,
          start: cs,
          end: ce,
          contentStart,
          hasMarker: hasCellMarker,
          align: typeof align === "string" ? align : null,
          text,
        });
        cellWg += cell.length;
      }
      /** @type {TableRowInfo} */
      const info = {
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
 * @param {string} richText
 * @param {Map<number, any>} opening
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function visibleSlice(richText, opening, start, end) {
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
 * @param {any} doc
 * @param {string} blockId
 * @param {{ tableIndex: number; rowIndex: number }} rowTarget
 * @param {unknown} column
 * @param {any} [reads]
 */
export function resolveTableCell(doc, blockId, rowTarget, column, reads) {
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
  if (!tableRows?.length)
    throw refused("node_type_mismatch", "Target does not name a table row", "node_id");
  const header = tableRows[0];
  const row = tableRows[rowTarget.rowIndex];
  if (!row) throw refused("node_type_mismatch", "Target does not name a table row", "node_id");
  const headerWidth = header.cells.length;
  if (row.cells.length > headerWidth)
    throw refused(
      "ragged_table",
      "This table row has more cells than the header row; repair the table with replace_nodes on the table's node_id.",
      "node_id",
    );
  const wanted = column.trim();
  const matches = [];
  for (let i = 0; i < headerWidth; i++) {
    if (header.cells[i].text.trim() === wanted) matches.push(i);
  }
  if (!matches.length)
    throw refused(
      "column_not_found",
      `Column "${wanted}" was not found in the table header`,
      "column",
    );
  if (matches.length > 1)
    throw refused(
      "column_ambiguous",
      `Column "${wanted}" appears ${matches.length} times in the table header`,
      "column",
    );
  const colIndex = matches[0];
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
 * Build a stored block marker object matching `model/wordgard-doc.mjs`.
 * @param {string} type
 * @param {string[]} parents
 * @param {Record<string, unknown>} [attrs]
 */
function makeMarker(type, parents, attrs = {}) {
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
 * @param {any} doc
 * @param {string} blockId
 * @param {TableRowInfo} row
 * @param {TableRowInfo} header
 * @param {any} [reads]
 */
export function padShortRow(doc, blockId, row, header, reads) {
  const missing = header.cells.length - row.cells.length;
  if (missing <= 0) return;
  const path = textPath(blockId);
  let at = row.end;
  /** @type {any[]} */
  const spans = [];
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
 * Split one GFM table row line into raw cell strings, respecting escaped pipes
 * (`\|`) and backtick code spans (`` `a | b` ``). Returns `null` when the line
 * is not a valid GFM table row (missing pipes or a header separator line).
 * Each string is the inline Markdown insert_markdown writes into that cell,
 * and what replace_match's replacement_markdown takes for the whole cell.
 * @param {string} line
 * @returns {string[] | null}
 */
export function splitGfmRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  // Strip one optional leading and trailing unescaped pipe.
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !isEscaped(inner, inner.length - 1)) inner = inner.slice(0, -1);
  if (!inner.length) return null;

  /** @type {string[]} */
  const cells = [];
  let current = "";
  let inCode = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      if (i + 1 < inner.length && inner[i + 1] === "|") {
        // Unescape `\|` outside code spans (inside code spans keep as literal or unescape per GFM).
        current += "|";
        i++;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < inner.length && inner[i + ticks] === "`") ticks++;
      const run = "`".repeat(ticks);
      if (inCode === 0) inCode = ticks;
      else if (inCode === ticks) inCode = 0;
      current += run;
      i += ticks - 1;
      continue;
    }
    if (ch === "|" && inCode === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  // Reject GFM alignment separator rows (e.g. | --- | :---: | ---: |).
  if (cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell))) return null;
  return cells;
}

/**
 * @param {string} text
 * @param {number} index
 */
function isEscaped(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

/**
 * Parse `markdown` as one or more GFM table body rows for a table whose header
 * has `header.cells.length` columns, returning Automerge spans ready to splice.
 * @param {string} markdown
 * @param {TableRowInfo} header
 */
export function parseInsertedTableRows(markdown, header) {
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
  /** @type {any[]} */
  const spans = [];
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
 * Insert one or more GFM table rows directly after `anchor` (`table-row` target)
 * inside `anchor.key`, preserving the table's `node_id` and every untouched
 * row's `node_id`.
 * @param {any} doc
 * @param {{ key: string; tableIndex: number; rowIndex: number; end: number }} anchor
 * @param {string} markdown
 * @param {{ trace?: any[]; touched?: string[]; budget?: any; reads?: any }} [context]
 */
export function insertTableRows(doc, anchor, markdown, { trace, touched, budget, reads } = {}) {
  const key = anchor.key;
  const r = reads ?? blockReads(doc);
  spendInPlaceRead(budget, doc, key);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This block holds content from a newer version of Pages that this version can't read, so insert_markdown can't write inside it.",
    );

  const beforeAddresses = r.addresses(key);
  const beforeTables = tableRowsInBlock(doc, key, beforeAddresses);
  const beforeRows = beforeTables.byTable.get(anchor.tableIndex);
  if (!beforeRows?.length || !beforeRows[anchor.rowIndex])
    throw Object.assign(Error("Table row not found"), {
      code: "node_not_found",
      editField: "after_node_id",
    });
  const header = beforeRows[0];
  if (beforeRows[anchor.rowIndex].cells.length > header.cells.length)
    throw refused(
      "ragged_table",
      "This table row has more cells than the header row; repair the table with replace_nodes on the table's node_id.",
      "after_node_id",
    );
  const beforeIds = beforeRows.map((row) => row.id);
  const { spans, rowCount } = parseInsertedTableRows(markdown, header);

  const path = textPath(key);
  const start = beforeRows[anchor.rowIndex].end;
  let at = start;
  /** @type {Array<{ at: number; length: number; marks: Record<string, any> }>} */
  const runs = [];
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
            expand: /** @type {"none" | "both" | "after" | "before"} */ (markExpand(name)),
          },
          name,
          run.marks[name],
        );
  stampSpans(doc, spans);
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
 * @param {any} doc
 * @param {{ node_id: string; through_node_id?: string }} op
 * @param {{
 *   first: { kind: string; key: string; tableIndex: number; rowIndex: number; start: number; end: number };
 *   last: { kind: string; key: string; tableIndex: number; rowIndex: number; start: number; end: number };
 * }} range
 * @param {any[]} [trace]
 * @param {any} [reads]
 */
export function deleteTableRows(doc, op, { first, last }, trace, reads) {
  if (first.kind !== last.kind)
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
      "This block holds content from a newer version of Pages that this version can't read, so delete_node can't remove a row inside it.",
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
  trace?.push({ type: "block", block_id: key });
  return { count };
}
