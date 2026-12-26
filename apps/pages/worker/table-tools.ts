/**
 * The agent edge of live tables: `query_table` reads rows and `write_table`
 * writes them by id. Neither takes a Page revision, since a row write depends
 * on no text the caller read. A write runs through the document journal
 * (mutations.ts documentMutation), so a retry with its nonce returns its
 * receipt, and through the same applyTableOps the viewer runs for a person.
 */
import * as A from "@automerge/automerge/slim";
import {
  applyTableOps,
  spreadRows,
  tableRefusal,
  type TableDoc,
  type TableOp,
} from "../model/table-doc.ts";
import { isMap } from "../model/view-record.ts";
import {
  DEFAULT_ROWS,
  MAX_ROWS_PER_READ,
  MAX_ROWS_PER_WRITE,
  MAX_TABLE_COLUMNS,
  TABLE_ID_PATTERN,
  cellFits,
  queryRows,
  validTableId,
  type ColumnType,
  type LiveTable,
} from "../shared/live-tables.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import { HttpError } from "./auth.ts";
import { TABLE_MODULE, keyedDoc } from "./document-modules.ts";
import { documentMutation, recoverDocumentMutations } from "./mutations.ts";
import { operationEntryBytes, requireJournalRoom } from "./operation-journal.ts";

export type MutationInput = Parameters<typeof documentMutation>[0];
export type TableArgs = Record<string, unknown>;

const DEFAULT_BYTES = 64 * 1024;
const encoder = new TextEncoder();

/** A refusal thrown by the shared table code, as an HTTP answer. */
export function tableHttpError(error: unknown): unknown {
  if (error instanceof HttpError || !isMap(error) || typeof error.status !== "number") return error;
  return Object.assign(
    new HttpError(error.status, String(error.message), String(error.code)),
    isMap(error.details) && { details: error.details },
  );
}

const invalid = (message: string) => new HttpError(400, message, "invalid_arguments");

export function requireTableId(value: unknown): string {
  if (!validTableId(value)) throw invalid(`table_id must match ${TABLE_ID_PATTERN}`);
  return value;
}

/** What names a table to a reader: its title, columns and size. */
export const tableSummary = (table: LiveTable) => ({
  ...(table.title && { title: table.title }),
  rows: table.rows.length,
  columns: table.columns.map(({ id, name, type }) => ({ id, name, type })),
});

const wholeNumber = (value: unknown, name: string, low: number, high: number, fallback: number) => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high)
    throw invalid(`${name} must be a whole number from ${low} to ${high}`);
  return value;
};

const stringList = (value: unknown, name: string, max: number): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || value.some((one) => typeof one !== "string"))
    throw invalid(`${name} must be a list of up to ${max} strings`);
  return value;
};

/** `query_table`: a Page's tables, or one table's matching rows. */
export function queryTable(
  tables: { ids(): string[]; read(tableId: string): LiveTable | undefined },
  args: TableArgs,
): Record<string, unknown> {
  if (args.table_id === undefined) {
    if (Object.keys(args).some((key) => !["page_id", "limit", "offset"].includes(key)))
      throw invalid("Name a table_id to query rows. Without one, query_table lists the tables.");
    return {
      tables: tables.ids().flatMap((table_id) => {
        const table = tables.read(table_id);
        return table ? [{ table_id, ...tableSummary(table) }] : [];
      }),
    };
  }
  const tableId = requireTableId(args.table_id);
  const table = tables.read(tableId);
  if (!table) throw unknownTable(tableId, tables.ids());
  if (args.filter !== undefined && !isMap(args.filter))
    throw invalid('filter must be an object, such as {"status": "open", "score": {"gte": 3}}');
  if (args.search !== undefined && typeof args.search !== "string")
    throw invalid("search must be text");
  const limit = wholeNumber(args.limit, "limit", 0, MAX_ROWS_PER_READ, DEFAULT_ROWS);
  const offset = wholeNumber(args.offset, "offset", 0, 1_000_000, 0);
  const fields = stringList(args.fields, "fields", MAX_TABLE_COLUMNS + 1);
  const ids = table.columns.map(({ id }) => id);
  const unknown = fields?.find((id) => id !== "id" && !ids.includes(id));
  if (unknown !== undefined)
    throw tableHttpError(
      tableRefusal("unknown_column", `The table has no column "${unknown.slice(0, 64)}"`, {
        columns: ids,
      }),
    );
  let matched;
  try {
    matched = queryRows(table, {
      ...(args.filter !== undefined && { filter: args.filter as Record<string, unknown> }),
      ...(args.search !== undefined && { search: args.search as string }),
      sort: stringList(args.sort, "sort", 8) ?? [],
    });
  } catch (error) {
    throw tableHttpError(error);
  }
  const shown = fields ?? ids;
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const row of matched.slice(offset, offset + limit)) {
    const read: Record<string, unknown> = { id: row.id };
    for (const id of shown)
      if (id !== "id" && Object.hasOwn(row.cells, id)) read[id] = row.cells[id];
    bytes += encoder.encode(JSON.stringify(read)).byteLength;
    // One row always comes back, so a caller paging by next_offset moves on.
    if (bytes > DEFAULT_BYTES && rows.length) break;
    rows.push(read);
  }
  const next = offset + rows.length;
  // A cell a person typed that its column's type can't hold.
  const mismatched = table.columns
    .filter(({ id, type }) =>
      rows.some((row) => row[id] !== undefined && !cellFits(type, row[id] as string)),
    )
    .map(({ id }) => id);
  return {
    table_id: tableId,
    ...tableSummary(table),
    total_rows: table.rows.length,
    matched_rows: matched.length,
    rows,
    next_offset: limit > 0 && next < matched.length ? next : null,
    ...(mismatched.length && { mismatched_columns: mismatched }),
  };
}

export const unknownTable = (tableId: string, held: string[]) =>
  Object.assign(
    new HttpError(
      404,
      `No live table "${tableId}" here, which holds ${held.length ? held.join(", ") : "none"}. Create one with write_table and columns.`,
      "unknown_table",
    ),
    { details: { table_ids: held } },
  );

const WRITE_KEYS = ["page_id", "nonce", "table_id", "title", "columns", "rows", "delete_rows"];

/** `write_table`'s arguments as table operations, in the order they run:
 * title, columns, deletions, then rows. */
export function writeOperations(args: TableArgs): TableOp[] {
  const extra = Object.keys(args).find((key) => !WRITE_KEYS.includes(key));
  if (extra !== undefined)
    throw invalid(
      `write_table does not take ${extra.slice(0, 64)}; it takes ${WRITE_KEYS.join(", ")}`,
    );
  const ops: TableOp[] = [];
  if (args.title !== undefined) {
    if (typeof args.title !== "string") throw invalid("title must be text");
    ops.push({ op: "set_title", title: args.title });
  }
  if (args.columns !== undefined) {
    if (!Array.isArray(args.columns) || args.columns.length > MAX_TABLE_COLUMNS)
      throw invalid(`columns must be a list of up to ${MAX_TABLE_COLUMNS} columns`);
    for (const column of args.columns) {
      if (!isMap(column) || typeof column.id !== "string")
        throw invalid("Each column is {id, name?, type?} or {id, delete: true}");
      const stray = Object.keys(column).find(
        (key) => !["id", "name", "type", "delete"].includes(key),
      );
      if (stray !== undefined) throw invalid(`A column does not take ${stray.slice(0, 64)}`);
      if (column.delete === true) {
        ops.push({ op: "delete_column", id: column.id });
        continue;
      }
      for (const key of ["name", "type"])
        if (column[key] !== undefined && typeof column[key] !== "string")
          throw invalid(`A column's ${key} must be text`);
      ops.push({
        op: "set_column",
        id: column.id,
        ...(column.name !== undefined && { name: column.name as string }),
        ...(column.type !== undefined && { type: column.type as ColumnType }),
      });
    }
  }
  const deleted = stringList(args.delete_rows, "delete_rows", MAX_ROWS_PER_WRITE) ?? [];
  for (const id of new Set(deleted)) ops.push({ op: "delete_row", id });
  if (args.rows !== undefined) {
    if (!Array.isArray(args.rows) || args.rows.length > MAX_ROWS_PER_WRITE)
      throw invalid(
        `rows must be a list of up to ${MAX_ROWS_PER_WRITE} rows. Send more in another call.`,
      );
    const seen = new Set<string>();
    for (const row of args.rows) {
      if (!isMap(row) || typeof row.id !== "string")
        throw invalid(
          'Each row is an object with an "id" and column values: {"id": "...", "status": "open"}',
        );
      const { id, ...flat } = row as { id: string } & Record<string, unknown>;
      // Some models nest the values. No cell is an object, so {id, cells: {…}}
      // can't mean anything else.
      const cells = isMap(flat.cells) && Object.keys(flat).length === 1 ? flat.cells : flat;
      if (seen.has(id))
        throw invalid(
          `rows names id "${id.slice(0, 80)}" twice. Send each row once with all its cells.`,
        );
      if (deleted.includes(id))
        throw invalid(`"${id.slice(0, 80)}" is in both rows and delete_rows`);
      seen.add(id);
      ops.push({ op: "upsert_row", id, cells });
    }
  }
  if (!ops.length) throw invalid("write_table needs title, columns, rows or delete_rows");
  return ops;
}

/** What a table write uses of its Page host. */
export type TableToolsHost = {
  readonly storage: MutationInput["storage"];
  readonly hostActorPrefix: string | undefined;
  readonly pageId: string;
  readonly tables: import("./page-tables.ts").PageTables;
  pageDoc(): A.Doc<unknown>;
  editable(): boolean;
  flush(): Promise<void>;
  /** Check the caller's edit access again, from the request. */
  recheck(): Promise<void>;
};

/** Ops in one write worth readying the table for. */
const SPREAD_OPS = 32;

/** `write_table`: create a table, or change one. */
export async function writeTable(
  host: TableToolsHost,
  {
    operation,
    args,
    identity,
    agent,
  }: Pick<MutationInput, "operation" | "args" | "identity" | "agent">,
) {
  const tableId = requireTableId(args.table_id);
  const ops = writeOperations(args);
  await host.tables.requireWritable(tableId);
  const doc = keyedDoc(TABLE_MODULE, tableId);
  const served = host.tables.handle(tableId);
  if (served && host.editable())
    await recoverDocumentMutations(host.storage, served, () => host.flush(), doc);
  if (served && ops.length >= SPREAD_OPS) spreadRows(served.doc());
  let genesis: A.Doc<TableDoc> | undefined;
  const uuid = await host.tables.uuid(tableId);
  const handle = {
    doc: () =>
      (host.tables.handle(tableId)?.doc() ??
        (genesis ??= TABLE_MODULE.derived.genesis(uuid))) as A.Doc<Record<string, unknown>>,
    update: (fn: never, options: never) => {
      const live = host.tables.handle(tableId);
      if (!live) throw Error("The table isn't served");
      return live.update(fn, options);
    },
  } as unknown as MutationInput["handle"];
  try {
    return await documentMutation({
      storage: host.storage,
      ...(host.hostActorPrefix !== undefined && { hostActorPrefix: host.hostActorPrefix }),
      handle,
      doc,
      // Row writes have their own nonces, apart from edit_page's.
      lane: "table",
      pageId: host.pageId,
      operation,
      args,
      identity,
      ...(agent !== undefined && { agent }),
      baseRevision: () => undefined,
      // The Page's stamp gates every document of the Page (plain-sync.ts).
      guard: (input) => {
        requireSupportedSchema(host.pageDoc());
        return input;
      },
      schemaDoc: () => host.pageDoc(),
      prepare: async () => {
        // Access can change while the journal is read.
        if (host.tables.handle(tableId)) {
          await host.tables.requireRoom(tableId);
          return host.recheck();
        }
        // Rows for a table nobody made are a wrong table_id, not a new table.
        if (!ops.some((op) => op.op === "set_column"))
          throw unknownTable(tableId, host.tables.ids());
        // Check the whole write against an empty table before one exists, so
        // a refused first write creates nothing.
        const trial = A.clone(handle.doc() as unknown as A.Doc<TableDoc>);
        let after: A.Doc<TableDoc> | undefined;
        try {
          after = A.change(trial, (draft) => void applyTableOps(draft, ops, { strict: true }));
        } catch (error) {
          throw tableHttpError(error);
        } finally {
          A.free(after ?? trial);
        }
        await host.tables.create(tableId, async () => {
          // The journal's own check stays the check of record; this one is
          // generous, so a full journal leaves no empty table behind.
          await requireJournalRoom(host.storage, {
            bytes: 2 * operationEntryBytes("", args) + 4096,
          });
          await host.recheck();
        });
      },
      apply: (draft) => {
        try {
          const held = new Set(Object.keys((draft as unknown as TableDoc).rows));
          const empty = ops.flatMap((op) =>
            op.op === "upsert_row" && held.has(op.id) && !Object.keys(op.cells).length
              ? [op.id]
              : [],
          );
          const counts = applyTableOps(draft as unknown as TableDoc, ops, { strict: true });
          const { missing, ...changed } = counts;
          return {
            table_id: tableId,
            ...changed,
            rows: Object.keys((draft as unknown as TableDoc).rows).length,
            ...(missing.length && { not_found: missing }),
            ...(empty.length && {
              warnings: [
                `No column values came with ${empty.length === 1 ? "row" : "rows"} ${empty.slice(0, 5).join(", ")}${empty.length > 5 ? ", …" : ""}, so nothing changed there. Send them beside id: {"id": "…", "column_id": "value"}, or as {"id": "…", "cells": {"column_id": "value"}}.`,
              ],
            }),
          };
        } catch (error) {
          throw tableHttpError(error);
        }
      },
      flush: () => host.flush(),
    });
  } finally {
    if (genesis) A.free(genesis);
  }
}
