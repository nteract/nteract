// The block types a Page's rich text can hold, declared once.
//
// Plain data with no Wordgard import, so the Worker, the viewer and the agent
// guidance can all read it. Each entry names a stored block
// marker type and what every layer needs to know about it:
//
// - `block`: the Automerge block marker type, as stored.
// - `kind`:
//     text            holds inline content (paragraph, heading)
//     text-container  holds only text and line breaks, so a block inside one
//                     can't be drawn where it was stored (code block, cell)
//     container       holds blocks (quote, aside, list item, table, row)
//     leaf            a block with no content (rule, dataframe, view)
//     embed           an inline marker (image, hard break)
// - `governsFirstParagraph`: set_node on the text of the container's first
//   paragraph changes the container, though that paragraph has a marker of
//   its own (model/set-node.ts): checking a task through its text, refusing
//   to retype a list item. True for quotes, asides and list items; a list
//   item's label already names the item, a quote's says "first paragraph".
// - `feature`: the model/features.json feature that gates it, or null.
// - `label` / `plural`: how a refusal names a node, or several, of this type.
// - `retype`: set_node may change a node between types that share this group
//   (a paragraph and a heading).
// - `attrs`: stored attribute name → { type, values | min/max, agent, set,
//   scope, nullable }. `agent` is the name agents read and write when it
//   differs from the stored one; `set` names the operation that may change
//   it; `scope: "column"` applies the change to the whole table column;
//   `nullable` lets null clear it.
// - `insert`: how agents create it (`op`), and what the host checks before
//   the change (worker/index.ts prepare): the stored asset kind it names
//   (`asset`), or that it names one of the Page's views (`view: true`).
//   Several types may share an op; insert_node picks one by node.type.
//
// Agent-facing names are the same everywhere: a node's `type` is its stored
// block name (`code-block`), and its attrs are the `agent` names. read_page
// reports them, set_node and insert_node take them.
//
// node-registry.test.mjs checks the entries against features.json and the
// Wordgard model, so a new type can't be added in one
// place only.
import { isImmutableString } from "@automerge/automerge/slim";
import { ICON_COLORS } from "./icon-catalog.ts";
import { CALLOUT_TONES } from "./callout-catalog.ts";

export type Alignment = "left" | "center" | "right";
export type NodeKind = "text" | "text-container" | "container" | "leaf" | "embed";
export type NodeAttrSpec = {
  type: string;
  values?: readonly string[];
  min?: number;
  max?: number;
  agent?: string;
  set?: string;
  scope?: string;
  nullable?: boolean;
  required?: boolean;
};
export type NodeInsertSpec = {
  op: string;
  asset: string | null;
  view?: boolean;
};
export type NodeTypeEntry = {
  block: string;
  kind: NodeKind;
  retype: string | null;
  label: string;
  plural: string | null;
  governsFirstParagraph: boolean;
  feature: string | null;
  attrs: Readonly<Record<string, NodeAttrSpec>>;
  insert: Readonly<NodeInsertSpec> | null;
};
export type InsertOperationTarget = Readonly<{ asset: string | null; view: boolean }>;
export type SettableAttrEntry = { spec: NodeAttrSpec; stored: string; blocks: readonly string[] };

export const ALIGNMENTS: readonly Alignment[] = Object.freeze(["left", "center", "right"]);
export const HEADING_LEVELS = Object.freeze({ min: 1, max: 6 });

const entry = (
  block: string,
  fields: {
    kind: NodeKind;
    label: string;
    retype?: string | null;
    plural?: string | null;
    governsFirstParagraph?: boolean;
    feature?: string | null;
    attrs?: Readonly<Record<string, NodeAttrSpec>>;
    insert?: Readonly<NodeInsertSpec> | null;
  },
): Readonly<NodeTypeEntry> =>
  Object.freeze({
    block,
    retype: null,
    plural: null,
    governsFirstParagraph: false,
    feature: null,
    attrs: Object.freeze({}),
    insert: null,
    ...fields,
  });

export const NODE_TYPES = Object.freeze([
  entry("paragraph", {
    kind: "text",
    retype: "text",
    label: "a paragraph",
    plural: "paragraphs",
  }),
  entry("heading", {
    kind: "text",
    retype: "text",
    label: "a heading",
    plural: "headings",
    attrs: Object.freeze({
      level: { type: "integer", ...HEADING_LEVELS, set: "set_node", required: true },
    }),
  }),
  entry("code-block", {
    kind: "text-container",
    label: "a code block",
    plural: "code blocks",
    attrs: Object.freeze({ params: { type: "language", agent: "language", set: "set_node" } }),
  }),
  entry("blockquote", {
    kind: "container",
    governsFirstParagraph: true,
    label: "a quote's first paragraph",
  }),
  entry("callout", {
    kind: "container",
    governsFirstParagraph: true,
    feature: "callout",
    label: "a callout's first paragraph",
    plural: "callouts",
    attrs: Object.freeze({
      tone: { type: "enum", values: CALLOUT_TONES, set: "set_node", nullable: true },
      icon: { type: "icon", set: "set_node", nullable: true },
    }),
  }),
  entry("aside", {
    kind: "container",
    governsFirstParagraph: true,
    label: "an aside's first paragraph",
  }),
  entry("unordered-list-item", {
    governsFirstParagraph: true,
    kind: "container",
    label: "a bulleted list item",
    attrs: Object.freeze({
      icon: { type: "icon", set: "set_node", nullable: true },
      icon_color: { type: "enum", values: ICON_COLORS, set: "set_node", nullable: true },
    }),
  }),
  entry("ordered-list-item", {
    governsFirstParagraph: true,
    kind: "container",
    label: "a numbered list item",
  }),
  entry("task-list-item", {
    governsFirstParagraph: true,
    kind: "container",
    label: "a task list item",
    plural: "task list items",
    attrs: Object.freeze({ checked: { type: "boolean", set: "set_node" } }),
  }),
  entry("table", { kind: "container", label: "a table" }),
  entry("table-row", { kind: "container", label: "a table row" }),
  entry("table-cell", {
    kind: "text-container",
    label: "a table cell",
    plural: "table cells",
    attrs: Object.freeze({
      align: { type: "enum", values: ALIGNMENTS, nullable: true, scope: "column", set: "set_node" },
    }),
  }),
  entry("table-header", {
    kind: "text-container",
    label: "a table header cell",
    plural: "table cells",
    attrs: Object.freeze({
      align: { type: "enum", values: ALIGNMENTS, nullable: true, scope: "column", set: "set_node" },
    }),
  }),
  entry("horizontal-rule", {
    kind: "leaf",
    feature: "horizontal-rule",
    label: "a horizontal rule",
  }),
  entry("footnote-ref", {
    kind: "embed",
    feature: "footnotes",
    label: "a footnote reference",
    attrs: { note_id: { type: "string", required: true } },
  }),
  entry("inline-math", {
    kind: "embed",
    feature: "latex-math",
    label: "an inline equation",
    attrs: { tex: { type: "string", required: true } },
  }),
  entry("icon", {
    kind: "embed",
    feature: "icons",
    label: "an inline icon",
    attrs: Object.freeze({
      name: { type: "icon", required: true },
      color: { type: "enum", values: ICON_COLORS },
    }),
  }),
  entry("component", {
    kind: "embed",
    feature: "components",
    label: "an inline component",
    attrs: Object.freeze({ name: { type: "string", required: true } }),
  }),
  entry("display-math", {
    kind: "text-container",
    feature: "latex-math",
    label: "a display equation",
  }),
  entry("image", {
    kind: "embed",
    label: "an image",
    attrs: Object.freeze({
      src: { type: "string", agent: "asset_id" },
      alt: { type: "string" },
      title: { type: "string" },
      align: { type: "enum", values: ALIGNMENTS },
    }),
    insert: Object.freeze({ op: "insert_image", asset: "image" }),
  }),
  entry("hard-break", { kind: "embed", label: "a line break" }),
  entry("dataframe", {
    kind: "leaf",
    feature: "dataframe",
    label: "a dataframe",
    attrs: Object.freeze({
      src: { type: "string", agent: "asset_id" },
      media_type: { type: "string" },
      title: { type: "string" },
    }),
    insert: Object.freeze({ op: "insert_node", asset: "dataset" }),
  }),
  entry("view", {
    kind: "leaf",
    feature: "view",
    label: "a view",
    attrs: Object.freeze({ view_id: { type: "string" } }),
    insert: Object.freeze({ op: "insert_node", asset: null, view: true }),
  }),
]);

const BY_BLOCK: Map<string, Readonly<NodeTypeEntry>> = new Map(
  NODE_TYPES.map((type) => [type.block, type]),
);

/**
 * A stored marker name (a type or a parent) as a string, or null when it is
 * neither a string nor an ImmutableString. A peer can store any value there,
 * and String() on a map can throw (a map whose toString isn't a function), so
 * every reader converts stored names through this.
 */
export function markerName(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (isImmutableString(raw) && typeof raw.val === "string") return raw.val;
  return null;
}

/**
 * A stored marker value's type as a string, or null when it has none.
 */
export const markerType = (value: unknown): string | null =>
  value && typeof value === "object" ? markerName((value as { type?: unknown }).type) : null;

/**
 * The registry entry for a stored block marker type, or undefined.
 */
export const nodeType = (block: unknown): Readonly<NodeTypeEntry> | undefined => {
  const name = markerName(block);
  return name === null ? undefined : BY_BLOCK.get(name);
};

/**
 * Whether this build knows a stored block marker type.
 */
export const isKnownBlock = (block: unknown): boolean => {
  const name = markerName(block);
  return name !== null && BY_BLOCK.has(name);
};

/** Marker types whose content is only text and line breaks. */
export const TEXT_CONTAINERS = Object.freeze(
  new Set(NODE_TYPES.filter((type) => type.kind === "text-container").map((type) => type.block)),
);

/**
 * How a refusal names a node of `block`'s type.
 */
export const nodeLabel = (block: unknown): string => nodeType(block)?.label ?? `a ${block} node`;

/**
 * Whether `level` is a heading level the schema accepts.
 */
export const validHeadingLevel = (level: unknown): level is number =>
  typeof level === "number" &&
  Number.isInteger(level) &&
  level >= HEADING_LEVELS.min &&
  level <= HEADING_LEVELS.max;

/**
 * Whether `value` is a stored image or table-column alignment.
 */
export const validAlignment = (value: unknown): value is Alignment =>
  typeof value === "string" && (ALIGNMENTS as readonly string[]).includes(value);

/**
 * Each node-creating operation, and for each block type it creates, what
 * the host checks first: `{ op: { block: { asset, view } } }`.
 */
export const INSERT_OPERATIONS: Readonly<
  Record<string, Readonly<Record<string, InsertOperationTarget>>>
> = Object.freeze(
  (() => {
    const out: Record<string, Record<string, InsertOperationTarget>> = {};
    for (const type of NODE_TYPES) {
      if (!type.insert) continue;
      (out[type.insert.op] ??= {})[type.block] = Object.freeze({
        asset: type.insert.asset,
        view: !!type.insert.view,
      });
    }
    for (const value of Object.values(out)) Object.freeze(value);
    return out;
  })(),
);

/** Leaf blocks that draw stored data (a dataframe, a view): no Pages writer
 * stores one inside a text container, and every reader draws one there as a
 * notice. */
export const DATA_LEAVES = Object.freeze(new Set(["dataframe", "view"]));

/**
 * The node-creating operation `name`, as `{ block: { asset, view } }`, or
 * undefined. Own keys only, so an op named `constructor` or `__proto__`
 * isn't one.
 */
export const insertOperation = (
  name: unknown,
): Readonly<Record<string, InsertOperationTarget>> | undefined =>
  typeof name === "string" && Object.hasOwn(INSERT_OPERATIONS, name)
    ? INSERT_OPERATIONS[name]
    : undefined;

/**
 * The block types operation `name` creates.
 */
export const insertedTypes = (name: unknown): string[] => Object.keys(insertOperation(name) ?? {});

/**
 * Every attribute set_node may change, by agent name: its spec and the block
 * types that hold it. One name has one spec across types.
 */
export const SETTABLE_ATTRS: Readonly<Record<string, SettableAttrEntry>> = Object.freeze(
  (() => {
    const out: Record<string, { spec: NodeAttrSpec; stored: string; blocks: string[] }> = {};
    for (const type of NODE_TYPES)
      for (const [stored, spec] of Object.entries(type.attrs)) {
        if (spec.set !== "set_node") continue;
        const name = spec.agent ?? stored;
        out[name] ??= { spec, stored, blocks: [] };
        out[name].blocks.push(type.block);
      }
    for (const value of Object.values(out)) Object.freeze(value.blocks);
    return out;
  })(),
);

/**
 * The settable attribute `name` on `block`, as `{ stored, spec }`, or
 * undefined.
 */
export function settableAttr(
  block: unknown,
  name: string,
): { stored: string; spec: NodeAttrSpec } | undefined {
  const type = nodeType(block);
  if (!type) return undefined;
  for (const [stored, spec] of Object.entries(type.attrs))
    if (spec.set === "set_node" && (spec.agent ?? stored) === name) return { stored, spec };
  return undefined;
}

/**
 * "task list items", "paragraphs and headings": how a refusal names a set of
 * block types.
 */
export function pluralLabel(blocks: readonly string[]): string {
  const names = [...new Set(blocks.map((block) => nodeType(block)?.plural ?? `${block} nodes`))];
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

/**
 * Block types a node of `block`'s type may become through set_node.
 */
export const retypeTargets = (block: unknown): string[] => {
  const group = nodeType(block)?.retype;
  return group ? NODE_TYPES.filter((type) => type.retype === group).map((type) => type.block) : [];
};
