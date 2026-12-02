// @ts-check
// What a Page's Parquet dataset holds, read from its footer: row count, and
// each column's type, null count and bounds. Sift's WASM decodes the footer
// (`parquet_footer_summary`); no data page is read.
//
// An asset id names the SHA-256 of immutable bytes, so its summary never
// changes. The asset is normative; the agent summary is derived from it and kept
// beside it in the Page's bucket, under the asset prefix that permanent
// deletion clears (image-assets.mjs `deleteUploadedAssets`). Deleting the
// object costs one recomputation. A change to what is stored changes
// SUMMARY_FORMAT, which names the object, so older objects are never read.

import { imageAssetKey } from "./image-assets.mjs";

/**
 * @typedef {import("./image-assets.mjs").AssetR2Bucket} AssetR2Bucket
 * @typedef {{
 *   name: string;
 *   data_type: string;
 *   nullable: boolean;
 *   null_count: number | null;
 *   min: unknown;
 *   max: unknown;
 *   bounded_row_groups: number;
 *   bounds_exact: boolean;
 * }} SiftFooterColumn
 * @typedef {{
 *   num_rows: number;
 *   num_row_groups: number;
 *   created_by: string | null | undefined;
 *   columns: SiftFooterColumn[];
 * }} SiftFooterSummary
 * @typedef {{
 *   name: string;
 *   type: string;
 *   nullable: boolean;
 *   null_count: number | null;
 *   min: unknown;
 *   max: unknown;
 *   bounds_exact: boolean;
 * }} AgentSummaryColumn
 * @typedef {{
 *   rows: number;
 *   row_groups: number;
 *   created_by: string | null;
 *   column_count: number;
 *   columns: AgentSummaryColumn[];
 *   columns_truncated?: boolean;
 * }} AgentDatasetSummary
 * @typedef {{
 *   parquet_footer_length: (trailer: Uint8Array) => number;
 *   parquet_footer_summary: (tail: Uint8Array, size: number) => SiftFooterSummary;
 * }} SiftWasmModule
 * @typedef {{ summary: AgentDatasetSummary; unreadable?: undefined } | { unreadable: string; summary?: undefined }} StoredSummaryRecord
 */

export const SUMMARY_FORMAT = 1;
/** The first read of a dataset's end. Most footers fit in it. */
export const TAIL_BYTES = 64 * 1024;
/** A longer footer is not summarized. */
export const MAX_FOOTER_BYTES = 1024 * 1024;
/** Columns an agent summary lists; `column_count` counts them all. */
export const MAX_SUMMARY_COLUMNS = 200;
/** JSON bytes an agent summary's columns stay within, so a source read
 * keeps room under the default read budget. */
export const MAX_SUMMARY_BYTES = 32 * 1024;
/** A text bound longer than this is left out rather than cut. */
export const MAX_TEXT_BOUND = 200;
/** Summaries a Page host keeps in memory. A Page holds up to 64 sources. */
const MEMORY_ENTRIES = 64;
const FOOTER_TRAILER = 8;

/**
 * @param {string} pageId
 * @param {string} assetId
 * @returns {string}
 */
export const datasetSummaryKey = (pageId, assetId) =>
  `${imageAssetKey(pageId, assetId)}/footer-summary.v${SUMMARY_FORMAT}.json`;

/**
 * The stored dataset's end, enough to hold its footer: one ranged read, and
 * a second when the footer is longer than the first. Null when the dataset
 * isn't stored. Throws `FooterUnreadable` for a footer too long to read.
 * @param {AssetR2Bucket} bucket
 * @param {string} key
 * @param {(trailer: Uint8Array) => number} footerLength
 * @returns {Promise<{ tail: Uint8Array; size: number } | null>}
 */
export async function readParquetTail(bucket, key, footerLength) {
  const head = await bucket.head(key);
  if (!head) return null;
  const size = head.size;
  const first = Math.min(size, TAIL_BYTES);
  let tail = await rangeBytes(bucket, key, size - first, first);
  const needed = footerLength(tail.subarray(-FOOTER_TRAILER)) + FOOTER_TRAILER;
  if (needed > MAX_FOOTER_BYTES + FOOTER_TRAILER)
    throw new FooterUnreadable(`The footer is ${needed} bytes, over ${MAX_FOOTER_BYTES}`);
  if (needed > tail.length) {
    if (needed > size) throw new FooterUnreadable("The footer is longer than the file");
    tail = await rangeBytes(bucket, key, size - needed, needed);
  }
  return { tail, size };
}

/**
 * @param {AssetR2Bucket} bucket
 * @param {string} key
 * @param {number} offset
 * @param {number} length
 * @returns {Promise<Uint8Array>}
 */
async function rangeBytes(bucket, key, offset, length) {
  const object = await bucket.get(key, { range: { offset, length } });
  if (!object) throw Error("Dataset changed while its footer was read");
  return new Uint8Array(await object.arrayBuffer());
}

/** A footer Sift refused, or one too long to read. Its bytes never change,
 * so the refusal is stored like a summary. */
export class FooterUnreadable extends Error {}

/**
 * The agent's view of Sift's summary: `{ rows, row_groups, created_by,
 * column_count, columns }`, each column `{ name, type, nullable, null_count,
 * min, max, bounds_exact }`. `type` is the Arrow type the file reads as.
 * `min` and `max` bound the whole file or are null: Sift reports per-file
 * bounds only when every row group's statistics are usable. Dates are
 * `YYYY-MM-DD`, timestamps ISO 8601 in UTC (Sift reports both in epoch
 * milliseconds), and an infinite bound the string `"Infinity"` or
 * `"-Infinity"`, so the summary is plain JSON. `bounds_exact` is false when a
 * writer truncated a text bound. The list stops at MAX_SUMMARY_COLUMNS
 * columns or MAX_SUMMARY_BYTES of JSON, with `columns_truncated` true.
 * @param {SiftFooterSummary} sift
 * @returns {AgentDatasetSummary}
 */
export function agentSummary(sift) {
  /** @type {AgentDatasetSummary} */
  const summary = {
    rows: sift.num_rows,
    row_groups: sift.num_row_groups,
    created_by: textOrNull(sift.created_by),
    column_count: sift.columns.length,
    columns: [],
  };
  let bytes = jsonBytes(summary);
  for (const column of sift.columns.slice(0, MAX_SUMMARY_COLUMNS)) {
    const bounded = column.bounded_row_groups === sift.num_row_groups;
    /** @param {unknown} value */
    const bound = (value) => (bounded ? boundValue(value, column.data_type) : null);
    /** @type {AgentSummaryColumn} */
    const entry = {
      name: column.name,
      type: column.data_type,
      nullable: column.nullable,
      null_count: column.null_count,
      min: bound(column.min),
      max: bound(column.max),
      bounds_exact: bounded && column.bounds_exact,
    };
    // One more for the comma between entries.
    bytes += jsonBytes(entry) + 1;
    if (bytes > MAX_SUMMARY_BYTES) break;
    summary.columns.push(entry);
  }
  if (summary.columns.length < sift.columns.length) summary.columns_truncated = true;
  return summary;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
const jsonBytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
/**
 * @param {unknown} value
 * @returns {string | null}
 */
const textOrNull = (value) =>
  typeof value === "string" && value.length <= MAX_TEXT_BOUND ? value : null;

/**
 * @param {unknown} value
 * @param {string} type
 * @returns {unknown}
 */
function boundValue(value, type) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return textOrNull(value);
  if (typeof value !== "number") return value;
  if (!Number.isFinite(value)) return Number.isNaN(value) ? null : String(value);
  if (/^Date(32|64)$/.test(type)) return new Date(value).toISOString().slice(0, 10);
  if (type.startsWith("Timestamp(")) return new Date(value).toISOString();
  return value;
}

/** Sift modules that trapped. A trap leaves a module's memory in no known
 * state, and wasm-bindgen glue can't be initialized again, so a trapped
 * module summarizes nothing more until its isolate is replaced. */
/** @type {WeakSet<object>} */
const trapped = new WeakSet();

/**
 * One Page host's dataset summaries: memory, then the stored summary, then
 * Sift over the dataset's footer, storing the agent summary it gives.
 * `sift` loads the `#sift-wasm` module; tests pass their own.
 * `summary(assetId)` resolves to the agent summary, or null when the dataset
 * is missing or its footer is unreadable. Bucket failures and a trapped
 * Sift reject. After `close()` nothing is stored: a write already in flight
 * deletes what it wrote, so a purge's prefix deletion leaves nothing behind.
 */
export class DatasetSummaries {
  /** @type {AssetR2Bucket} */
  #bucket;
  /** @type {string} */
  #pageId;
  /** @type {() => Promise<SiftWasmModule>} */
  #sift;
  /** @type {Map<string, StoredSummaryRecord>} */
  #memory = new Map();
  #closed = false;

  /**
   * @param {{
   *   bucket: AssetR2Bucket;
   *   pageId: string;
   *   sift?: () => Promise<SiftWasmModule>;
   * }} options
   */
  constructor({
    bucket,
    pageId,
    sift = () => /** @type {Promise<SiftWasmModule>} */ (import("#sift-wasm")),
  }) {
    this.#bucket = bucket;
    this.#pageId = pageId;
    this.#sift = sift;
  }

  /** Stop storing summaries: the Page's assets are being deleted. */
  close() {
    this.#closed = true;
  }

  /**
   * @param {string} assetId
   * @returns {Promise<AgentDatasetSummary | null>}
   */
  async summary(assetId) {
    if (this.#memory.has(assetId)) return this.#memory.get(assetId)?.summary ?? null;
    const key = datasetSummaryKey(this.#pageId, assetId);
    const cached = await this.#bucket.get(key);
    /** @type {StoredSummaryRecord | null} */
    const stored = cached ? JSON.parse(await cached.text()) : await this.#compute(assetId, key);
    if (stored === null) return null;
    this.#memory.set(assetId, stored);
    if (this.#memory.size > MEMORY_ENTRIES) {
      const oldest = this.#memory.keys().next().value;
      if (oldest !== undefined) this.#memory.delete(oldest);
    }
    return stored.summary ?? null;
  }

  /**
   * `{ summary }` or `{ unreadable }`, stored; null for a missing dataset.
   * @param {string} assetId
   * @param {string} key
   * @returns {Promise<StoredSummaryRecord | null>}
   */
  async #compute(assetId, key) {
    const sift = await this.#sift();
    if (trapped.has(sift)) throw Error("Sift trapped earlier in this isolate");
    /** @type {StoredSummaryRecord} */
    let stored;
    try {
      const read = await readParquetTail(
        this.#bucket,
        imageAssetKey(this.#pageId, assetId),
        sift.parquet_footer_length,
      );
      if (!read) return null;
      stored = { summary: agentSummary(sift.parquet_footer_summary(read.tail, read.size)) };
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        trapped.add(sift);
        // The same bytes trap again; record them as unreadable.
        stored = { unreadable: `Sift trapped on this footer: ${error.message}` };
      } else if (error instanceof FooterUnreadable || typeof error === "string") {
        // Sift refuses a footer by throwing its message as a string.
        stored = { unreadable: String(error instanceof Error ? error.message : error) };
      } else throw error;
    }
    if (this.#closed) return stored;
    await this.#bucket.put(key, JSON.stringify(stored), {
      httpMetadata: { contentType: "application/json" },
    });
    if (this.#closed) await this.#bucket.delete(key);
    return stored;
  }
}
