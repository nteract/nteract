// The inline mark registry. Every writer, validator and projection reads mark
// names, value shapes and expand rules from marks.json. Rendering stays in each
// editor's code, keyed by mark name.
import { safeUrl } from "../shared/safe-url.ts";
import registry from "./marks.json" with { type: "json" };
export { safeUrl };

export type MarkFieldRule = { type: "url" | "string"; required?: boolean; nullable?: boolean };
export type MarkFlagRule = { type: "flag" };
export type MarkStringRule = { type: "string"; enum?: readonly string[]; pattern?: string };
export type MarkJsonObjectRule = { type: "json-object"; fields: Record<string, MarkFieldRule> };
export type MarkValueRule = MarkFlagRule | MarkStringRule | MarkJsonObjectRule;
export type MarkSpec = {
  name: string;
  value: MarkValueRule;
  expand: "none" | "before" | "after" | "both";
  markdown: string;
  feature?: string;
};
export type MarkRegistry = { version: number; marks: readonly MarkSpec[] };

export const MARK_REGISTRY: MarkRegistry = registry as MarkRegistry;

const specs: Map<string, MarkSpec> = new Map(MARK_REGISTRY.marks.map((spec) => [spec.name, spec]));
export const MARK_NAMES = Object.freeze(MARK_REGISTRY.marks.map((spec) => spec.name));
function palette(name: string) {
  const rule = markSpec(name).value;
  if (rule.type !== "string" || !rule.enum?.length) throw Error("Expected a palette for " + name);
  return Object.freeze([...rule.enum]);
}
export const HIGHLIGHT_COLORS = palette("highlight");
// Color and variant travel as one mark, so a concurrent recolor cannot
// inherit a different writer's variant. Keep the original stored values.
const storedColors = palette("color");
export const TEXT_COLORS = Object.freeze(
  storedColors.filter((color) => color !== "muted" && !color.startsWith("light-")),
);
export function isTextColor(value: unknown): value is string {
  return typeof value === "string" && storedColors.includes(value);
}

export function textColorAttributes(value: unknown): Record<string, string> {
  if (!isTextColor(value)) throw Error("Invalid color mark value");
  if (TEXT_COLORS.includes(value)) return { "data-text-color": value };
  return {
    "data-text-color": value === "muted" ? "gray" : value.slice("light-".length),
    "data-variant": "light",
  };
}
export const DEFAULT_HIGHLIGHT = HIGHLIGHT_COLORS[0];

export const isKnownMark = (name: string) => specs.has(name);

export function markSpec(name: string): MarkSpec {
  const spec = specs.get(name);
  if (!spec) throw Error(`Unsupported rich mark: ${name}`);
  return spec;
}

// Marks a newer build wrote keep their characters but do not spread: expanding
// an unknown mark over new typing would invent formatting this build can't show.

export const markExpand = (name: string): "none" | "before" | "after" | "both" =>
  specs.get(name)?.expand ?? "none";
// Automerge `updateSpans` configuration. Equivalent to Wordgard's `expand`.

export const updateSpansConfig: Readonly<import("@automerge/automerge/slim").UpdateSpansConfig> =
  Object.freeze({
    defaultExpand: "both",
    perMarkExpand: Object.freeze(
      Object.fromEntries(
        MARK_REGISTRY.marks
          .filter((spec) => spec.expand !== "both")
          .map((spec) => [spec.name, spec.expand]),
      ),
    ),
  });

function fieldValid(field: MarkFieldRule, value: unknown): boolean {
  if (value === undefined) return !field.required;
  if (value === null) return !!field.nullable && !field.required;
  if (field.type === "url") return safeUrl(value);
  if (field.type === "string") return typeof value === "string";
  return false;
}

function stringValid(rule: MarkStringRule, value: unknown): value is string {
  return (
    typeof value === "string" &&
    ((rule.enum ?? []).includes(value) || (!!rule.pattern && new RegExp(rule.pattern).test(value)))
  );
}

/**
 * Decode one stored Automerge mark value. Throws when the value is not the
 * registry's shape. Flags decode to `true`, JSON objects to plain objects.
 */
export function decodeMarkValue(
  name: string,
  value: unknown,
): true | string | Record<string, string | null> {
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
    let parsed: unknown;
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
        ([key, field]) => !fieldValid(field, (parsed as Record<string, unknown>)[key]),
      )
    )
      throw Error(`Invalid ${name} mark value`);
    return parsed as Record<string, string | null>;
  }
  throw Error(`Unsupported ${name} mark value type`);
}

/**
 * Encode a decoded value for Automerge storage. JSON objects are written with
 * every registry field in registry order, absent optional fields as null.
 */
export function encodeMarkValue(name: string, value: unknown): true | string {
  const rule = markSpec(name).value;
  if (rule.type === "flag") return decodeMarkValue(name, value === true ? true : value) as true;
  if (rule.type === "string") return decodeMarkValue(name, value) as string;
  if (rule.type === "json-object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error(`Invalid ${name} mark value`);
    const record = value as Record<string, unknown>;
    const encoded = JSON.stringify(
      Object.fromEntries(Object.keys(rule.fields).map((key) => [key, record[key] ?? null])),
    );
    decodeMarkValue(name, encoded);
    return encoded;
  }
  throw Error(`Unsupported ${name} mark value type`);
}

/**
 * Validate a stored value without decoding it.
 */
export function validateMarkValue(name: string, value: unknown): void {
  decodeMarkValue(name, value);
}

/** The lighter shade of a stored color. Uncolored text uses muted gray. */
export function lightTextColor(value: unknown): string {
  if (value === undefined || value === "gray") return "muted";
  if (!isTextColor(value)) throw Error("Invalid color mark value");
  if (!TEXT_COLORS.includes(value)) return value;
  return decodeMarkValue("color", "light-" + value) as string;
}

/** Normalize caller input (API or Markdown import) for a text or highlight color. */
export function normalizeTextColor(value: unknown, variant?: unknown): string {
  const color = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (typeof color !== "string" || !TEXT_COLORS.includes(color))
    throw Error(
      `Invalid color. Use ${TEXT_COLORS.join(", ")}. For muted text use gray with variant "light".`,
    );
  if (variant === undefined) return color;
  if (variant !== "light") throw Error('Use variant "light" or omit it for the regular shade.');
  return lightTextColor(color);
}
export function normalizeHighlight(value: unknown): string {
  const color = typeof value === "string" ? value.trim().toLowerCase() : value;
  return decodeMarkValue("highlight", color) as string;
}

/**
 * JSON Schema for one format_match `add` object, derived from the registry.
 */
export function formatAddSchema(): {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  minProperties: 1;
} {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const spec of MARK_REGISTRY.marks) {
    const rule = spec.value;
    if (rule.type === "flag") properties[spec.name] = { type: "boolean" };
    else if (rule.type === "string" && !rule.pattern)
      properties[spec.name] = { type: "string", enum: rule.enum };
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
  properties.color = { type: "string", enum: TEXT_COLORS };
  properties.variant = {
    type: "string",
    enum: ["light"],
    description:
      "Soften the given or existing text color and mute default text. Set color alone to restore regular.",
  };
  return { type: "object", properties, minProperties: 1 };
}
