import { TABLE_PROSE_WIDTH_PX } from "../model/table-layout.ts";
import { DATASET_MAX_BYTES, PARQUET_MEDIA_TYPE, parseAssetPath } from "../shared/dataset-assets.ts";
import { updateWideDefault } from "./wide-blocks.ts";

export type DataframeLimits = Readonly<{
  maxBytes: number;
  maxRows: number;
  maxColumns: number;
  maxDecodedBytes: number;
}>;

/**
 * Sift's decode limits for a Page dataset (sift-table.tsx). maxBytes is the
 * upload cap; the row, column and memory caps bound what a small, highly
 * compressed file can expand to in the reader's tab. Sift calls these a
 * loading guardrail, not a sandbox.
 */
export const DATAFRAME_LIMITS: DataframeLimits = Object.freeze({
  maxBytes: DATASET_MAX_BYTES,
  maxRows: 250_000,
  maxColumns: 256,
  // Sift's default, so a table that loads today keeps loading.
  maxDecodedBytes: 128 * 1024 * 1024,
});

/** The name of the error a CSV that doesn't parse, or crosses a limit,
 * rejects with (csv-arrow.ts). The source store keeps it like a result. */
export const CSV_UNREADABLE = "CsvUnreadable";

/**
 * The bytes of a Page's Parquet dataset, read with the reader's own session.
 * Throws a message for people: a reader without access, a removed asset, an
 * asset on another Page or one that isn't a dataset each say so instead of
 * failing in the decoder. `mediaType` is the type the asset must be stored
 * as: Parquet for a table or chart, or the source's own type for a file a
 * module view reads as CSV.
 */
export async function fetchDataset(
  src: string | null | undefined,
  {
    pageId,
    signal,
    request = fetch,
    mediaType = PARQUET_MEDIA_TYPE,
  }: {
    pageId?: string;
    signal?: AbortSignal;
    request?: typeof fetch;
    mediaType?: string;
  } = {},
): Promise<Uint8Array> {
  const path = parseAssetPath(src);
  if (!path || typeof src !== "string")
    throw Error("Table source needs a src that is a Page asset path.");
  // A dataframe only shows this Page's datasets. A src naming another Page
  // (written by an older or modified client) is refused before any request.
  if (path.pageId !== pageId) throw Error("This dataset belongs to another Page.");
  const response = await request(src, { credentials: "same-origin", signal });
  if (response.status === 401 || response.status === 403)
    throw Error("You don't have access to this dataset.");
  if (response.status === 404) throw Error("This dataset isn't stored on this Page.");
  if (!response.ok) throw Error(`Couldn't load the dataset (${response.status}).`);
  // The asset route names the stored type in X-Pages-Media-Type, and serves
  // some types under another Content-Type (worker/image-assets.ts).
  const type = (response.headers.get("x-pages-media-type") ?? response.headers.get("content-type"))
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== mediaType)
    throw Error(
      mediaType === PARQUET_MEDIA_TYPE
        ? "This asset isn't a Parquet dataset."
        : "This file's media type doesn't match its source.",
    );
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Add Sift's stylesheet to `document` once.
 */
export function ensureSiftStyles(document: Document, css: string) {
  if (document.querySelector("style[data-pages-sift]")) return;
  const style = document.createElement("style");
  style.setAttribute("data-pages-sift", "");
  style.textContent = css;
  document.head.append(style);
}

// Sift chrome and row-pixel estimates (same constants as
// src/isolated-renderer/sift-renderer.tsx; Pages fits linearly up to the ceiling).
const SIFT_HEADER_PX = 104;
const SIFT_FOOTER_PX = 36;
const SIFT_ROW_PX = 40;
export const DATAFRAME_MIN_HEIGHT_PX = 220;
export const DATAFRAME_MAX_HEIGHT_PX = 720;

/**
 * Natural container height (px) for a Sift table of `rowCount` rows, bounded
 * between the minimum chrome height and the desktop ceiling. CSS
 * `--dataframe-max-height` further clamps to the current viewport.
 */
export function dataframeFitHeight(rowCount: number): number {
  if (!Number.isFinite(rowCount) || rowCount <= 0) return DATAFRAME_MIN_HEIGHT_PX;
  const maxRows = Math.ceil(
    (DATAFRAME_MAX_HEIGHT_PX - SIFT_HEADER_PX - SIFT_FOOTER_PX) / SIFT_ROW_PX,
  );
  if (rowCount >= maxRows) return DATAFRAME_MAX_HEIGHT_PX;
  const fit = SIFT_HEADER_PX + Math.floor(rowCount) * SIFT_ROW_PX + SIFT_FOOTER_PX;
  return Math.min(DATAFRAME_MAX_HEIGHT_PX, Math.max(DATAFRAME_MIN_HEIGHT_PX, fit));
}

/**
 * Set or clear `--dataframe-height` on a dataframe canvas container so small
 * tables stay compact and larger tables grow up to `--dataframe-max-height`.
 */
export function applyDataframeHeight(container: HTMLElement, rowCount: number | null) {
  if (rowCount === null) {
    container.style.removeProperty("--dataframe-height");
    return;
  }
  container.style.setProperty("--dataframe-height", `${dataframeFitHeight(rowCount)}px`);
}

// Sift's row-number gutter (~48px) plus vertical scrollbar and frame border.
const SIFT_CHROME_WIDTH_PX = 64;
const SIFT_FALLBACK_COLUMN_PX = 160;

/**
 * True when a loaded Sift table's natural column widths exceed the 960px prose
 * measure so it benefits from opening on the wide breakout stage by default.
 */
export function dataframePrefersWide(
  columns: readonly { width?: number }[] | null | undefined,
  proseWidthPx: number = TABLE_PROSE_WIDTH_PX,
): boolean {
  if (!columns || columns.length < 4) return false;
  let total = SIFT_CHROME_WIDTH_PX;
  for (const col of columns) {
    total +=
      typeof col.width === "number" && Number.isFinite(col.width) && col.width > 0
        ? col.width
        : SIFT_FALLBACK_COLUMN_PX;
  }
  return total > proseWidthPx;
}

/**
 * Apply or clear the inferred auto-wide default on a dataframe's host frame.
 * Explicit reader toggles saved in `localStorage` remain untouched.
 */
export function applyDataframeWide(
  container: HTMLElement,
  columns: readonly { width?: number }[] | null | undefined,
): void {
  const frame = container.closest?.(".wordgard-dataframe-table") ?? null;
  updateWideDefault(frame, dataframePrefersWide(columns));
}
