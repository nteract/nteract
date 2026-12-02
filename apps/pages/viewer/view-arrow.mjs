// @ts-check
// A view embed's decoder for a Parquet or CSV source: Sift's WASM turns the
// Parquet bytes into one Arrow IPC stream, and a CSV source arrives as Arrow
// IPC already. The bytes may back several views on a Page; a view never
// transfers or changes them, and nothing stays in Sift's WASM store.
import { parquetToArrowStream } from "@nteract/sift";

/**
 * Whether `bytes` start with Parquet's magic, as Sift's loadTableFile tells
 * Parquet from Arrow IPC.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export const isParquet = (bytes) =>
  bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31;

/**
 * A source's normalized bytes (normalized-bytes.mjs) as Arrow IPC, the
 * dataset a view reads: Parquet decoded within `limits` (sift-dataset.mjs
 * DATAFRAME_LIMITS), and Arrow IPC, a CSV the source store converted within
 * the same limits, as it is.
 * @param {Uint8Array} bytes
 * @param {{ maxBytes?: number; maxRows?: number; maxColumns?: number; maxDecodedBytes?: number }} [limits]
 * @returns {Promise<Uint8Array>}
 */
export async function decodeArrow(bytes, { maxBytes, maxRows, maxColumns, maxDecodedBytes } = {}) {
  if (!isParquet(bytes)) return bytes;
  return parquetToArrowStream(bytes, { maxBytes, maxRows, maxColumns, maxDecodedBytes });
}
