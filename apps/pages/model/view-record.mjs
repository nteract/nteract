// @ts-check
import { catalogDigest } from "../shared/widget-imports.mjs";
import { isExecutableView } from "../shared/anywidget-view.mjs";
// Reading a stored view record (`pages.view`, model/view-doc.mjs): the
// rules a host write keeps, shared by the host, which writes views, and the
// viewer, which draws them. It imports no spec checker, so the viewer's
// editor chunk reads views without the chart code.
import { bindingOf } from "../shared/sources.mjs";
export { bindingOf };
import {
  MAX_VIEW_DATA,
  MAX_VIEW_TITLE,
  VIEW_REVISION_PATTERN,
  validDataName,
} from "../shared/views.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesSourceBinding} PagesSourceBinding
 * @typedef {keyof typeof STATUS} ViewErrorCode
 * @typedef {{
 *   revision?: unknown;
 *   catalog_revision?: unknown;
 *   title?: unknown;
 *   media_type?: unknown;
 *   data?: unknown;
 *   spec?: unknown;
 *   producer?: unknown;
 * }} ViewRecordDoc
 * @typedef {{
 *   view_id: string;
 *   title: string;
 *   media_type: string;
 *   revision: string;
 *   catalog_revision?: string;
 *   data?: Record<string, PagesSourceBinding>;
 *   spec: Record<string, unknown>;
 *   producer: { kind: string; at: string; by: Record<string, unknown> };
 * }} ViewRecord
 */

export const STATUS = {
  invalid_view: 400,
  view_not_found: 404,
  stale_view: 409,
  unknown_source: 400,
  unknown_source_revision: 400,
};
const REVISION = new RegExp(VIEW_REVISION_PATTERN);

/**
 * @param {ViewErrorCode} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
export function fail(code, message, details) {
  throw Object.assign(Error(message), {
    status: STATUS[code],
    code,
    ...(details ? { details } : {}),
  });
}
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isMap = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const validRevision = (value) =>
  typeof value === "string" && REVISION.test(value) && Number.isSafeInteger(Number(value));
/** A title a set_view may send; the writer stores it trimmed.
 * @param {unknown} title
 * @returns {title is string}
 */
export const validTitle = (title) =>
  typeof title === "string" && !!title.trim() && title.trim().length <= MAX_VIEW_TITLE;
/** A stored title as the writer stores it (trimmed), or undefined. The raw
 * string is bounded before any trim, so padding can't carry an unbounded
 * string past the check into the reader's result.
 * @param {unknown} title
 * @returns {string | undefined}
 */
const storedTitle = (title) =>
  typeof title === "string" && title.length <= MAX_VIEW_TITLE && title.trim()
    ? title.trim()
    : undefined;
/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const validTime = (value) =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));

/** A stored `data` map as plain bindings, or undefined when one is not a
 * binding a host write stores.
 * @param {unknown} data
 * @returns {Record<string, PagesSourceBinding> | undefined}
 */
function dataOf(data) {
  if (!isMap(data)) return undefined;
  const entries = Object.entries(data);
  if (entries.length > MAX_VIEW_DATA) return undefined;
  /** @type {[string, PagesSourceBinding][]} */
  const out = [];
  for (const [name, value] of entries) {
    const binding = bindingOf(value);
    if (!binding || !validDataName(name)) return undefined;
    out.push([name, binding]);
  }
  // Built from entries, so no key can reach a prototype.
  return Object.fromEntries(out);
}

/** The view a document holds, as an agent reads it with its spec, or
 * undefined for a document with no view yet. A record no host write
 * produces is invalid_view.
 * @param {ViewRecordDoc | null | undefined} doc
 * @param {string} viewId
 * @returns {ViewRecord | undefined}
 */
export function readView(doc, viewId) {
  if (!doc || doc.revision === undefined) return undefined;
  const producer = doc.producer;
  const data = dataOf(doc.data);
  const title = storedTitle(doc.title);
  /** @type {unknown} */
  let spec;
  try {
    spec = JSON.parse(String(doc.spec ?? ""));
  } catch {
    spec = undefined;
  }
  if (
    !validRevision(doc.revision) ||
    (doc.catalog_revision !== undefined &&
      (!isExecutableView(doc.media_type) ||
        typeof doc.catalog_revision !== "string" ||
        !catalogDigest.test(doc.catalog_revision))) ||
    !title ||
    typeof doc.media_type !== "string" ||
    !data ||
    (isExecutableView(doc.media_type) && Object.keys(data).length !== 0) ||
    !isMap(spec) ||
    !isMap(producer) ||
    typeof producer.kind !== "string" ||
    !validTime(producer.at) ||
    !isMap(producer.by)
  )
    fail("invalid_view", "Malformed view record");
  return {
    view_id: viewId,
    title,
    media_type: doc.media_type,
    revision: doc.revision,
    ...(doc.catalog_revision ? { catalog_revision: doc.catalog_revision } : {}),
    ...(isExecutableView(doc.media_type) ? {} : { data }),
    spec,
    producer: {
      kind: producer.kind,
      at: producer.at,
      by: JSON.parse(JSON.stringify(producer.by)),
    },
  };
}
