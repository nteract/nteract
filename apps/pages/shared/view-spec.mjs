// @ts-check
import { compileModuleView } from "./module-view.mjs";
import { ANYWIDGET_MEDIA_TYPE, MODULE_MEDIA_TYPE } from "./anywidget-view.mjs";
import { compileAnywidgetSpec } from "./anywidget-spec.mjs";
// Shared admission and rendering checks: charts bind dataset names through
// data; widgets compile direct source references from spec.
import { checkChartSpec } from "./chart-spec.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesViewDependency} PagesViewDependency
 * @typedef {import("@nteract/output-frame").AnywidgetSpec} AnywidgetSpec
 * @typedef {{ ok: true; names: string[] }} ChartCheckOk
 * @typedef {{ ok: true; dependencies: PagesViewDependency[] }} ModuleCheckOk
 * @typedef {{ ok: true; spec: AnywidgetSpec; dependencies: PagesViewDependency[] }} AnywidgetCheckOk
 * @typedef {{ ok: false; error: string }} ViewCheckError
 * @typedef {ChartCheckOk | ModuleCheckOk | AnywidgetCheckOk | ViewCheckError} ViewCheckResult
 */

/** UTF-8 bytes of a view's spec as JSON. */
export const VIEW_SPEC_MAX_BYTES = 64 * 1024;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** A data name as a refusal prints it: its first 64 characters as a JSON
 * string, so quotes and control characters stay escaped on one line.
 * @param {unknown} name
 * @returns {string}
 */
export const quotedDataName = (name) => JSON.stringify(String(name).slice(0, 64));

/** The most data names one refusal lists. */
const LISTED_NAMES = 8;

/** `names` as a refusal lists them: each quoted, at most LISTED_NAMES, then
 * how many more.
 * @param {readonly string[]} names
 * @returns {string}
 */
export function quotedDataNames(names) {
  const listed = names.slice(0, LISTED_NAMES).map(quotedDataName).join(", ");
  return names.length > LISTED_NAMES ? `${listed} and ${names.length - LISTED_NAMES} more` : listed;
}

/**
 * Why `data`, a view's `{ [data_name]: binding }` map, doesn't bind exactly
 * `names`, the data names its spec reads, or null.
 * @param {readonly string[]} names
 * @param {Record<string, unknown>} data
 * @returns {string | null}
 */
export function viewDataProblem(names, data) {
  const unbound = names.find((name) => !Object.hasOwn(data, name));
  if (unbound !== undefined)
    return `The spec reads ${quotedDataName(unbound)}, but data doesn't map it to a source.`;
  const unread = Object.keys(data).find((name) => !names.includes(name));
  if (unread !== undefined)
    return `data names ${quotedDataName(unread)}, but the spec doesn't read it.`;
  return null;
}

/**
 * Check `spec`. Charts return `{ ok: true, names }` and, when data is given,
 * require exactly those bindings. Widgets reject data and return their
 * compiled spec and dependencies. Refusals return `{ ok: false, error }`.
 * @param {unknown} spec
 * @param {unknown} [data]
 * @param {string} [mediaType]
 * @returns {ViewCheckResult}
 */
export function checkViewSpec(spec, data, mediaType) {
  if (!isObject(spec)) return { ok: false, error: "spec must be a JSON object." };
  /** @type {string} */
  let json;
  try {
    json = JSON.stringify(spec);
  } catch {
    return { ok: false, error: "spec must be plain JSON." };
  }
  if (new TextEncoder().encode(json).byteLength > VIEW_SPEC_MAX_BYTES)
    return { ok: false, error: `spec must be ${VIEW_SPEC_MAX_BYTES / 1024} KiB or smaller.` };
  // Surface the media-specific refusal directly to the caller.
  if (mediaType === MODULE_MEDIA_TYPE)
    return data === undefined
      ? compileModuleView(spec)
      : { ok: false, error: "Declare module files in spec.files and omit data." };
  if (mediaType === ANYWIDGET_MEDIA_TYPE) {
    if (data !== undefined)
      return {
        ok: false,
        error: "Anywidget views use direct source references in spec; omit data.",
      };
    return compileAnywidgetSpec(spec);
  }
  const checked = checkChartSpec(spec);
  if (!checked.ok || data === undefined) return checked;
  if (!isObject(data)) return { ok: false, error: "data must map each data name to a source." };
  const problem = viewDataProblem(checked.names, data);
  return problem ? { ok: false, error: problem } : checked;
}
