// @ts-check
// Datasets are Page assets beside images: the same private, hash-addressed
// store and the same /api/pages/:pageId/assets route. A Page shows one
// through a `dataframe` node, a block with no text whose attrs name an asset
// or a source binding and its media type. The viewer picks a renderer by media type; Parquet
// and CSV render as a Sift table.
import { bindingOf } from "./sources.mjs";
import { imageAssetUrl, validAssetId } from "./image-assets.mjs";
import { CSV_MEDIA_TYPE } from "./anywidget-view.mjs";

export const PARQUET_MEDIA_TYPE = "application/vnd.apache.parquet";
/** A comma-separated UTF-8 text file whose first row names the columns. A
 * dataframe node, a chart and a module view read it as a table. It is also an
 * upload type, defined beside the others in anywidget-view.mjs. */
export { CSV_MEDIA_TYPE };
export const DATASET_MAX_BYTES = 5 * 1024 * 1024;
export const DATASET_ACCEPT = `.parquet,${PARQUET_MEDIA_TYPE}`;

/** The block type of a dataframe node, in spans and features.json. */
export const DATAFRAME_BLOCK = "dataframe";
/** Media types a dataframe node can show. Each needs a viewer renderer. */
export const DATAFRAME_MEDIA_TYPES = Object.freeze([PARQUET_MEDIA_TYPE, CSV_MEDIA_TYPE]);
export const DATAFRAME_TITLE_MAX = 200;

const PAGE_ID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const ASSET_PATH = new RegExp(`^/api/pages/(${PAGE_ID})/assets/([a-f0-9]{64})$`);
const PAGE_ID_ONLY = new RegExp(`^${PAGE_ID}$`);

/** True for a Page id as an asset path names one.
 * @param {unknown} id
 * @returns {id is string}
 */
export const assetPageId = (id) => typeof id === "string" && PAGE_ID_ONLY.test(id);

/** `{ pageId, assetId }` for a same-origin Page asset path, otherwise null.
 * @param {unknown} src
 * @returns {{ pageId: string; assetId: string } | null}
 */
export function parseAssetPath(src) {
  const match = typeof src === "string" ? ASSET_PATH.exec(src) : null;
  return match && validAssetId(match[2]) ? { pageId: match[1], assetId: match[2] } : null;
}

/** True for a File the person means as a Parquet dataset. Browsers rarely
 * know the media type, so the extension decides when the type is generic.
 * @param {{ type?: string; name?: string } | null | undefined} file
 */
export function isParquetFile(file) {
  if (!file) return false;
  const type = String(file.type ?? "").toLowerCase();
  if (type === PARQUET_MEDIA_TYPE) return true;
  return (
    ["", "application/octet-stream", "application/x-parquet"].includes(type) &&
    /\.parquet$/i.test(String(file.name ?? ""))
  );
}

/**
 * The stored attrs of a dataframe node: exactly one of `src` (a Page asset
 * path) or `binding` ({source_id, revision?}), `media_type` one this build renders,
 * `title` a trimmed string
 * or null. Throws on anything else, including unknown keys, so a node can't
 * carry state no reader understands.
 * @param {unknown} value
 */
export function dataframeAttrs(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid dataframe node");
  const record =
    /** @type {{ src?: unknown; binding?: unknown; media_type?: unknown; title?: unknown }} */ (
      value
    );
  const extra = Object.keys(record).filter(
    (key) => !["src", "binding", "media_type", "title"].includes(key),
  );
  if (extra.length) throw Error(`Unknown dataframe attributes: ${extra.join(", ")}`);
  const binding = bindingOf(record.binding);
  if (record.binding !== undefined) {
    if (!binding || record.src !== undefined)
      throw Error("A dataframe takes binding {source_id, revision?} or src, never both");
  } else if (!parseAssetPath(record.src))
    throw Error("A dataframe's src must be a Page asset path");
  if (typeof record.media_type !== "string" || !DATAFRAME_MEDIA_TYPES.includes(record.media_type))
    throw Error(`A dataframe's media_type must be one of ${DATAFRAME_MEDIA_TYPES.join(", ")}`);
  if (record.title != null && typeof record.title !== "string")
    throw Error("A dataframe's title must be a string");
  // A title is one line: runs of whitespace (newlines included) collapse to
  // a space, and other control characters are refused.
  const title = record.title?.replace(/\s+/g, " ").trim() || null;
  // eslint-disable-next-line no-control-regex
  if (title && /[\u0000-\u001f\u007f]/.test(title))
    throw Error("A dataframe's title can't hold control characters");
  if (title && title.length > DATAFRAME_TITLE_MAX)
    throw Error(`A dataframe's title must be ${DATAFRAME_TITLE_MAX} characters or fewer`);
  return {
    ...(binding ? { binding } : { src: /** @type {string} */ (record.src) }),
    media_type: record.media_type,
    title,
  };
}

/**
 * Read a stored dataframe's attrs leniently, for decode and host validation.
 * A later build may add a media type or attrs under the same feature, so only
 * what this build relies on is checked: exactly one of an asset path or
 * source binding, `media_type` a string and `title` a string or absent. Callers keep the raw attrs to write
 * them back unchanged; renderers report a media type they can't draw.
 * @param {unknown} value
 */
export function readDataframe(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record =
    /** @type {{ src?: unknown; binding?: unknown; media_type?: unknown; title?: unknown }} */ (
      value
    );
  const { src, media_type } = record;
  const binding = bindingOf(record.binding);
  if (record.binding !== undefined ? !binding || src !== undefined : !parseAssetPath(src))
    return null;
  if (typeof media_type !== "string" || !media_type) return null;
  if (record.title != null && typeof record.title !== "string") return null;
  const title = record.title?.trim() || null;
  return { ...(binding ? { binding } : { src: /** @type {string} */ (src) }), media_type, title };
}

/** Node attrs for an asset on `pageId`.
 * @param {string} pageId
 * @param {{ asset_id?: string; binding?: unknown; media_type?: string; title?: string | null }} options
 */
export function dataframeFor(
  pageId,
  { asset_id, binding, media_type = PARQUET_MEDIA_TYPE, title = null },
) {
  if (binding !== undefined && asset_id !== undefined)
    throw Error("A dataframe takes asset_id or binding, never both");
  return dataframeAttrs({
    ...(binding !== undefined ? { binding } : { src: imageAssetUrl(pageId, asset_id ?? "") }),
    media_type,
    title,
  });
}
/** Scalar future attrs are preserved, alongside the one structured binding.
 * @param {string} key
 * @param {unknown} value
 */
export const dataframeValue = (key, value) =>
  key === "binding"
    ? !!bindingOf(value)
    : value === null || ["string", "number", "boolean"].includes(typeof value);
/** @param {{ title?: string | null; binding?: import("../types/pages.d.ts").PagesSourceBinding }} attrs */
export const dataframeLine = (attrs) =>
  attrs.binding
    ? `[Dataframe: ${attrs.title || "Table"}; source: ${attrs.binding.source_id}${attrs.binding.revision ? ` @ ${attrs.binding.revision}` : ""}]`
    : null;

/** A file name without its extension, as a default title.
 * @param {{ name?: string } | null | undefined} file
 */
export const titleFromFile = (file) =>
  String(file?.name ?? "")
    .replace(/\.[^.]+$/, "")
    .trim()
    .slice(0, DATAFRAME_TITLE_MAX) || null;
