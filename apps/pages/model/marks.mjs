// @ts-check
// The inline mark registry. Every writer, validator and projection reads mark
// names, value shapes and expand rules from marks.json. Rendering stays in each
// editor's code, keyed by mark name.
import registry from "./marks.json" with { type: "json" };

/**
 * @typedef {{ type: "url" | "string"; required?: boolean; nullable?: boolean }} MarkFieldRule
 * @typedef {{ type: "flag" }} MarkFlagRule
 * @typedef {{ type: "string"; enum?: readonly string[]; pattern?: string }} MarkStringRule
 * @typedef {{ type: "json-object"; fields: Record<string, MarkFieldRule> }} MarkJsonObjectRule
 * @typedef {MarkFlagRule | MarkStringRule | MarkJsonObjectRule} MarkValueRule
 * @typedef {{
 *   name: string;
 *   value: MarkValueRule;
 *   expand: "none" | "before" | "after" | "both";
 *   markdown: string;
 *   feature?: string;
 * }} MarkSpec
 * @typedef {{ version: number; marks: readonly MarkSpec[] }} MarkRegistry
 */

/** @type {MarkRegistry} */
export const MARK_REGISTRY = /** @type {MarkRegistry} */ (registry);
/** @type {Map<string, MarkSpec>} */
const specs = new Map(MARK_REGISTRY.marks.map((spec) => [spec.name, spec]));
export const MARK_NAMES = Object.freeze(MARK_REGISTRY.marks.map((spec) => spec.name));
const highlightRule = /** @type {MarkStringRule | undefined} */ (specs.get("highlight")?.value);
export const HIGHLIGHT_COLORS = Object.freeze([...(highlightRule?.enum ?? [])]);
export const DEFAULT_HIGHLIGHT = HIGHLIGHT_COLORS[0];

/** @param {string} name */
export const isKnownMark = (name) => specs.has(name);
/**
 * @param {string} name
 * @returns {MarkSpec}
 */
export function markSpec(name) {
  const spec = specs.get(name);
  if (!spec) throw Error(`Unsupported rich mark: ${name}`);
  return spec;
}

// Marks a newer build wrote keep their characters but do not spread: expanding
// an unknown mark over new typing would invent formatting this build can't show.
/**
 * @param {string} name
 * @returns {"none" | "before" | "after" | "both"}
 */
export const markExpand = (name) => specs.get(name)?.expand ?? "none";
// Automerge `updateSpans` configuration. Equivalent to Wordgard's `expand`.
/** @type {Readonly<import("@automerge/automerge/slim").UpdateSpansConfig>} */
export const updateSpansConfig = Object.freeze({
  defaultExpand: "both",
  perMarkExpand: Object.freeze(
    Object.fromEntries(
      MARK_REGISTRY.marks
        .filter((spec) => spec.expand !== "both")
        .map((spec) => [spec.name, spec.expand]),
    ),
  ),
});

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function safeUrl(value) {
  return (
    typeof value === "string" &&
    ![...value].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value.replace(/^(https?|mailto|tel):/i, ""))
  );
}

/**
 * @param {MarkFieldRule} field
 * @param {unknown} value
 * @returns {boolean}
 */
function fieldValid(field, value) {
  if (value === undefined) return !field.required;
  if (value === null) return !!field.nullable && !field.required;
  if (field.type === "url") return safeUrl(value);
  if (field.type === "string") return typeof value === "string";
  return false;
}

/**
 * @param {MarkStringRule} rule
 * @param {unknown} value
 * @returns {value is string}
 */
function stringValid(rule, value) {
  return (
    typeof value === "string" &&
    ((rule.enum ?? []).includes(value) || (!!rule.pattern && new RegExp(rule.pattern).test(value)))
  );
}

/** Decode one stored Automerge mark value. Throws when the value is not the
 * registry's shape. Flags decode to `true`, JSON objects to plain objects.
 * @param {string} name
 * @param {unknown} value
 * @returns {true | string | Record<string, string | null>}
 */
export function decodeMarkValue(name, value) {
  const rule = markSpec(name).value;
  if (rule.type === "flag") {
    if (value !== true) throw Error(`Invalid ${name} mark value`);
    return true;
  }
  if (rule.type === "string") {
    if (!stringValid(rule, value)) throw Error(`Invalid ${name} mark value`);
    return value;
  }
  if (rule.type === "json-object") {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = typeof value === "string" ? JSON.parse(value) : null;
    } catch {
      parsed = null;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).some((key) => !Object.hasOwn(rule.fields, key)) ||
      Object.entries(rule.fields).some(
        ([key, field]) => !fieldValid(field, /** @type {Record<string, unknown>} */ (parsed)[key]),
      )
    )
      throw Error(`Invalid ${name} mark value`);
    return /** @type {Record<string, string | null>} */ (parsed);
  }
  throw Error(`Unsupported ${name} mark value type`);
}

/** Encode a decoded value for Automerge storage. JSON objects are written with
 * every registry field in registry order, absent optional fields as null.
 * @param {string} name
 * @param {unknown} value
 * @returns {true | string}
 */
export function encodeMarkValue(name, value) {
  const rule = markSpec(name).value;
  if (rule.type === "flag")
    return /** @type {true} */ (decodeMarkValue(name, value === true ? true : value));
  if (rule.type === "string") return /** @type {string} */ (decodeMarkValue(name, value));
  if (rule.type === "json-object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error(`Invalid ${name} mark value`);
    const record = /** @type {Record<string, unknown>} */ (value);
    const encoded = JSON.stringify(
      Object.fromEntries(Object.keys(rule.fields).map((key) => [key, record[key] ?? null])),
    );
    decodeMarkValue(name, encoded);
    return encoded;
  }
  throw Error(`Unsupported ${name} mark value type`);
}

/** Validate a stored value without decoding it.
 * @param {string} name
 * @param {unknown} value
 * @returns {void}
 */
export function validateMarkValue(name, value) {
  decodeMarkValue(name, value);
}

/** Normalize caller input (API or Markdown import) for a highlight color.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeHighlight(value) {
  const color = typeof value === "string" ? value.trim().toLowerCase() : value;
  return /** @type {string} */ (decodeMarkValue("highlight", color));
}

/** JSON Schema for one format_match `add` object, derived from the registry.
 * @returns {{ type: "object"; properties: Record<string, Record<string, unknown>>; minProperties: 1 }}
 */
export function formatAddSchema() {
  /** @type {Record<string, Record<string, unknown>>} */
  const properties = {};
  for (const spec of MARK_REGISTRY.marks) {
    const rule = spec.value;
    if (rule.type === "flag") properties[spec.name] = { type: "boolean" };
    else if (rule.type === "string")
      properties[spec.name] = {
        type: "string",
        pattern: [...(rule.enum?.length ? [`^(?:${rule.enum.join("|")})$`] : []), rule.pattern]
          .filter(Boolean)
          .join("|"),
      };
    else if (rule.type === "json-object")
      properties[spec.name] = {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(rule.fields).map(([key, field]) => [
            key,
            { type: field.nullable ? ["string", "null"] : "string" },
          ]),
        ),
        required: Object.entries(rule.fields)
          .filter(([, field]) => field.required)
          .map(([key]) => key),
      };
  }
  return { type: "object", properties, minProperties: 1 };
}
