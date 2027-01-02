// The trusted components a Page can hold inline: each is a name and flat
// attributes, written `<Sparkline source="runs" column="pass" />`. Pages draws
// them with its own code, in the document, with no iframe. An attribute is
// data, never code: nothing here is evaluated.
//
// Two rules read a component:
// - `validComponent` is the stored form: any well-formed name with bounded
//   string attributes. A name this build has no renderer for is still a
//   component, so it keeps its place and draws a placeholder.
// - `componentProblem` checks the authored form: a name in COMPONENTS with exactly
//   the attributes it declares. Markdown writes pass through it, and the
//   viewer draws a placeholder for a stored component that fails it, since
//   ignoring an attribute could show a wrong value.
//
// `source` names one of the Page's named sources (sources-doc.ts). It gives no
// access: the reader's own session fetches the bytes.
import { SOURCE_ID_PATTERN } from "../shared/sources.ts";
import { validChannelName } from "../shared/view-state.ts";
import { ICON_COLORS, type IconColor } from "./icon-catalog.ts";

export type ComponentAttrs = Readonly<Record<string, string>>;
export type PageComponent = Readonly<{ name: string; attrs: ComponentAttrs }>;
export type ComponentAttrSpec = Readonly<{
  required?: boolean;
  values?: readonly string[];
  pattern?: RegExp;
}>;

const text: ComponentAttrSpec = Object.freeze({});
const where: ComponentAttrSpec = Object.freeze({ pattern: /^[^=]+=.*$/ });
const source: ComponentAttrSpec = Object.freeze({
  required: true,
  pattern: new RegExp(SOURCE_ID_PATTERN),
});
const color: ComponentAttrSpec = Object.freeze({ values: ICON_COLORS });
const principal: ComponentAttrSpec = Object.freeze({
  required: true,
  pattern: /^user:[^\s:"<>|]+:[^\s"<>|]+$/,
});
const agentSlug: ComponentAttrSpec = Object.freeze({
  required: true,
  pattern: /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
});

export const STAT_AGGREGATES = Object.freeze([
  "last",
  "first",
  "mean",
  "median",
  "sum",
  "min",
  "max",
  "count",
] as const);
export const STAT_FORMATS = Object.freeze(["number", "compact", "percent", "usd"] as const);

const format = Object.freeze({ values: STAT_FORMATS });
const weight = Object.freeze({ values: Object.freeze(["normal", "bold"]) });
const sparklineType = Object.freeze({ values: Object.freeze(["line", "bar"]) });
const textAgg = Object.freeze({ values: Object.freeze(["first", "last"]) });
const badgeText: ComponentAttrSpec = Object.freeze({ required: true, pattern: /\S/ });
const channel = Object.freeze({ required: true });
const CHANNEL_COMPONENTS: Readonly<Record<string, Readonly<Record<string, ComponentAttrSpec>>>> =
  Object.freeze({
    Sparkline: Object.freeze({ channel, type: sparklineType, color }),
    Stat: Object.freeze({ channel, format, weight, color }),
    Text: Object.freeze({ channel, weight, color }),
    Badge: Object.freeze({ channel, color }),
  });
const STATIC_COMPONENTS: Readonly<Record<string, Readonly<Record<string, ComponentAttrSpec>>>> =
  Object.freeze({
    Badge: Object.freeze({ text: badgeText, color }),
  });

/** Each component's attributes, in the order Markdown writes them. */
export const COMPONENTS: Readonly<Record<string, Readonly<Record<string, ComponentAttrSpec>>>> =
  Object.freeze({
    Sparkline: Object.freeze({
      source,
      column: Object.freeze({ required: true }),
      by: text,
      where,
      type: sparklineType,
      color,
    }),
    Stat: Object.freeze({
      source,
      column: Object.freeze({ required: true }),
      agg: Object.freeze({ values: STAT_AGGREGATES }),
      by: text,
      where,
      format,
      weight,
      color,
    }),
    Text: Object.freeze({
      source,
      column: Object.freeze({ required: true }),
      agg: textAgg,
      by: text,
      where,
      weight,
      color,
    }),
    Badge: Object.freeze({
      source,
      column: Object.freeze({ required: true }),
      agg: textAgg,
      by: text,
      where,
      color,
    }),
    User: Object.freeze({
      id: principal,
    }),
    Agent: Object.freeze({
      slug: agentSlug,
      owner: principal,
    }),
  });

/** Mention components that may appear in comments as well as Page prose and tables. */
export const MENTION_COMPONENTS = Object.freeze(["User", "Agent"] as const);
const MENTION_SET: ReadonlySet<string> = new Set(MENTION_COMPONENTS);

/** Whether `name` is an inline mention component (`<User />` or `<Agent />`). */
export const isMentionComponent = (name: string): boolean => MENTION_SET.has(name);

const NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const ATTR = /^[a-z][a-z0-9_-]{0,63}$/;
/** The most attributes one component stores. */
export const MAX_COMPONENT_ATTRS = 16;
/** The longest attribute value, in UTF-16 code units. */
export const MAX_COMPONENT_VALUE = 256;
// A value is written between double quotes in one tag, which may sit in a
// table cell: no quote, angle bracket, pipe, or line break.
const VALUE = /^[^"<>|\r\n]*$/;

const known = (name: string) => Object.hasOwn(COMPONENTS, name);

/** Whether this build draws components named `name`. */
export const isKnownComponent = known;

/**
 * A stored marker's attrs (`{ name, ...attributes }`) as a component, or null
 * when they aren't well formed.
 */
export function validComponent(raw: unknown): PageComponent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { name, ...rest } = raw as Record<string, unknown>;
  if (typeof name !== "string" || !NAME.test(name)) return null;
  const entries = Object.entries(rest);
  if (entries.length > MAX_COMPONENT_ATTRS) return null;
  for (const [key, value] of entries)
    if (
      !ATTR.test(key) ||
      typeof value !== "string" ||
      value.length > MAX_COMPONENT_VALUE ||
      !VALUE.test(value)
    )
      return null;
  return { name, attrs: ordered(name, rest as Record<string, string>) };
}

function attributeSpecs(name: string, attrs: ComponentAttrs) {
  if (Object.hasOwn(attrs, "channel") && Object.hasOwn(CHANNEL_COMPONENTS, name))
    return CHANNEL_COMPONENTS[name];
  if (Object.hasOwn(attrs, "text") && Object.hasOwn(STATIC_COMPONENTS, name))
    return STATIC_COMPONENTS[name];
  return COMPONENTS[name];
}

/** Whether `component` declares a `weight` attribute (`Stat` or `Text`). */
export function componentSupportsWeight(component: PageComponent): boolean {
  const specs = attributeSpecs(component.name, component.attrs);
  return !!specs && Object.hasOwn(specs, "weight");
}

/** Whether `component` declares a `color` attribute (`Stat`, `Text`, `Sparkline`, or `Badge`). */
export function componentSupportsColor(component: PageComponent): boolean {
  const specs = attributeSpecs(component.name, component.attrs);
  return !!specs && Object.hasOwn(specs, "color");
}

const TEXT_COLOR_TO_COMPONENT_COLOR: Readonly<Record<string, IconColor>> = Object.freeze({
  green: "success",
  orange: "warning",
  red: "destructive",
  blue: "info",
  purple: "accent",
  gray: "muted",
  muted: "muted",
});

/** Map a stored text-color mark (`marks.ts`) to a component semantic color (`ICON_COLORS`). */
export function textColorToComponentColor(storedColor: string): IconColor | null {
  const base = storedColor.startsWith("light-") ? storedColor.slice("light-".length) : storedColor;
  return Object.hasOwn(TEXT_COLOR_TO_COMPONENT_COLOR, base)
    ? TEXT_COLOR_TO_COMPONENT_COLOR[base]
    : null;
}

/** Declared attributes in catalog order, then any others by name. */
function ordered(name: string, attrs: Record<string, string>): ComponentAttrs {
  const declared = known(name) ? Object.keys(attributeSpecs(name, attrs)) : [];
  const rank = (key: string) => {
    const at = declared.indexOf(key);
    return at < 0 ? declared.length : at;
  };
  return Object.fromEntries(
    Object.entries(attrs).sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1)),
  );
}

/** Why an authored component is refused, or null when it is accepted. */
export function componentProblem(component: PageComponent): string | null {
  const { name, attrs } = component;
  if (!known(name))
    return `There is no <${name} /> component. Use ${Object.keys(COMPONENTS).join(" or ")}.`;
  const specs = attributeSpecs(name, attrs);
  if (specs.channel && !validChannelName(attrs.channel))
    return `<${name} /> needs a valid channel name.`;
  for (const key of Object.keys(attrs))
    if (!Object.hasOwn(specs, key))
      return `<${name} /> has no ${key} attribute. It takes ${Object.keys(specs).join(", ")}.`;
  for (const [key, spec] of Object.entries(specs)) {
    const value = Object.hasOwn(attrs, key) ? attrs[key] : undefined;
    if (value === undefined || value === "") {
      if (spec.required || value === "") return `<${name} /> needs a ${key}.`;
      continue;
    }
    if (spec.values && !spec.values.includes(value))
      return `<${name} /> ${key} is one of ${spec.values.join(", ")}.`;
    if (spec.pattern && !spec.pattern.test(value)) return `<${name} /> can't read ${key}.`;
  }
  if (attrs.agg === "count" && (attrs.format === "percent" || attrs.format === "usd"))
    return `<${name} /> counts rows, so its format is number or compact.`;
  return null;
}
