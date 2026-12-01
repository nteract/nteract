// @ts-check
import * as A from "@automerge/automerge/slim";

/** @typedef {string | number | boolean | null} ImageAttrScalar */

// The image codecs carry opaque scalar attrs, never interpret them as DOM
// attributes. Reject values JSON or the native string codec would change.
/**
 * @param {unknown} value
 * @returns {Record<string, ImageAttrScalar> | null}
 */
export function imageAttrs(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value).map(([key, v]) => [
    key,
    A.isImmutableString(v) ? String(v) : v,
  ]);
  if (
    entries.some(
      ([, v]) =>
        v !== null &&
        typeof v !== "string" &&
        typeof v !== "boolean" &&
        !(typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)),
    )
  )
    return null;
  return /** @type {Record<string, ImageAttrScalar>} */ (Object.fromEntries(entries));
}
