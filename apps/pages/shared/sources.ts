// The limits of a Page's named sources, shared by the sources document
// (model/sources-doc.ts) and the tool schemas (mcp.ts).
import { JSON_MEDIA_TYPE, OUTPUT_ASSET_TYPES } from "./output-view.ts";

/** The source media types set_source takes as inline `text`: the text types
 * among a source's types, the ones an agent writes by hand. Parquet, images,
 * audio and binary files go through an upload. */
export const INLINE_SOURCE_MEDIA_TYPES = Object.freeze(
  OUTPUT_ASSET_TYPES.filter((type) => type.startsWith("text/") || type === JSON_MEDIA_TYPE),
);
/** The most UTF-8 bytes one set_source `text` holds: 256 KiB, the length the
 * edit_page schema already allows a text argument. A module entry is
 * typically 6 to 35 KB. Larger files take an upload. */
export const INLINE_SOURCE_MAX_BYTES = 256 * 1024;
/** The most bytes one edit_page batch's inline text takes as JSON, all its
 * set_source texts together, quotes and escapes included as JSON.stringify
 * writes them (model/sources-doc.ts inlineTextJsonBytes). The Page host
 * reads at most 1 MiB of JSON for one tool call (worker/auth.ts readJson),
 * so a batch of source operations within this cap fits the request the
 * gateway forwards. The cap counts inline text only: a request that also
 * carries other large operations can pass the limit, and source operations
 * batch only with each other. A client that escapes more, such as every
 * non-ASCII character, can still send a request over the gateway's own 1 MiB
 * limit first. */
export const INLINE_SOURCE_BATCH_MAX_BYTES = 512 * 1024;

/** The most sources a Page holds. */
export const MAX_SOURCES = 64;
/** Active and retired IDs together, bounding the source map's projection work. */
export const MAX_SOURCE_IDS = 1024;
/** The longest source name, in UTF-16 code units. */
export const MAX_SOURCE_NAME = 200;
/** A source id: what an agent names a source by. */
export const SOURCE_ID_PATTERN = "^[a-z][a-z0-9_-]{0,63}$";
/** A source revision: decimal, minted by the host from "1". */
export const SOURCE_REVISION_PATTERN = "^[1-9][0-9]{0,15}$";

const SOURCE_ID = new RegExp(SOURCE_ID_PATTERN);
const REVISION = new RegExp(SOURCE_REVISION_PATTERN);

export const validSourceId = (id: unknown): id is string =>
  typeof id === "string" &&
  SOURCE_ID.test(id) &&
  !["constructor", "prototype", "__proto__"].includes(id);

export const validSourceName = (name: unknown): name is string =>
  typeof name === "string" && !!name.trim() && name.trim().length <= MAX_SOURCE_NAME;

// eslint-disable-next-line no-control-regex
export const sourceNameHasControl = (name: string) => /[\u0000-\u001f\u007f]/.test(name);
/**
 * The same reference for tables and views; no resolved asset is stored.
 */
export function bindingOf(
  value: unknown,
): import("../types/pages.d.ts").PagesSourceBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { source_id?: unknown; revision?: unknown };
  if (!validSourceId(record.source_id)) return undefined;
  if (Object.keys(record).some((key) => key !== "source_id" && key !== "revision"))
    return undefined;
  if (record.revision === undefined) return { source_id: record.source_id };
  return typeof record.revision === "string" &&
    REVISION.test(record.revision) &&
    Number.isSafeInteger(Number(record.revision))
    ? { source_id: record.source_id, revision: record.revision }
    : undefined;
}

const COLUMN_TYPES = ["text", "integer", "number", "boolean", "date", "timestamp"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export type Column = { name: string; type: ColumnType };
/** What a keyed source's entry declares: its key column, and every column in
 * file order with the type a row write must match (model/source-rows.ts). */
export type TableShape = { key: string; columns: Column[] };
export const MAX_COLUMN_NAME = 200;

/** A stored shape, or undefined for one no host write stores. */
export function tableShapeOf(value: unknown): TableShape | undefined {
  const { key, columns: stored } = (value ?? {}) as { key?: unknown; columns?: unknown };
  if (typeof key !== "string" || !Array.isArray(stored)) return undefined;
  const columns: Column[] = [];
  for (const column of stored as (Partial<Column> | null)[]) {
    if (typeof column?.name !== "string" || !COLUMN_TYPES.includes(column.type as ColumnType))
      return undefined;
    columns.push({ name: column.name, type: column.type as ColumnType });
  }
  return columns.some(({ name }) => name === key) ? { key, columns } : undefined;
}
