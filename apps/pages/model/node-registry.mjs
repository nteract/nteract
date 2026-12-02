// @ts-check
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
//   its own (model/set-node.mjs): checking a task through its text, refusing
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
//   the change (worker/index.mjs prepare): the stored asset kind it names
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

/**
 * @typedef {"left" | "center" | "right"} Alignment
 * @typedef {"text" | "text-container" | "container" | "leaf" | "embed"} NodeKind
 * @typedef {{
 *   type: string;
 *   values?: readonly string[];
 *   min?: number;
 *   max?: number;
 *   agent?: string;
 *   set?: string;
 *   scope?: string;
 *   nullable?: boolean;
 *   required?: boolean;
 * }} NodeAttrSpec
 * @typedef {{
 *   op: string;
 *   asset: string | null;
 *   view?: boolean;
 * }} NodeInsertSpec
 * @typedef {{
 *   block: string;
 *   kind: NodeKind;
 *   retype: string | null;
 *   label: string;
 *   plural: string | null;
 *   governsFirstParagraph: boolean;
 *   feature: string | null;
 *   attrs: Readonly<Record<string, NodeAttrSpec>>;
 *   insert: Readonly<NodeInsertSpec> | null;
 * }} NodeTypeEntry
 * @typedef {Readonly<{ asset: string | null; view: boolean }>} InsertOperationTarget
 * @typedef {{ spec: NodeAttrSpec; stored: string; blocks: readonly string[] }} SettableAttrEntry
 */

/** @type {readonly Alignment[]} */
export const ALIGNMENTS = Object.freeze(["left", "center", "right"]);
export const HEADING_LEVELS = Object.freeze({ min: 1, max: 6 });

/**
 * @param {string} block
 * @param {{
 *   kind: NodeKind;
 *   label: string;
 *   retype?: string | null;
 *   plural?: string | null;
 *   governsFirstParagraph?: boolean;
 *   feature?: string | null;
 *   attrs?: Readonly<Record<string, NodeAttrSpec>>;
 *   insert?: Readonly<NodeInsertSpec> | null;
 * }} fields
 * @returns {Readonly<NodeTypeEntry>}
 */
const entry = (block, fields) =>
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
  entry("aside", {
    kind: "container",
    governsFirstParagraph: true,
    label: "an aside's first paragraph",
  }),
  entry("unordered-list-item", {
    governsFirstParagraph: true,
    kind: "container",
    label: "a bulleted list item",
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

/** @type {Map<string, Readonly<NodeTypeEntry>>} */
const BY_BLOCK = new Map(NODE_TYPES.map((type) => [type.block, type]));

/** A stored marker name (a type or a parent) as a string, or null when it is
 * neither a string nor an ImmutableString. A peer can store any value there,
 * and String() on a map can throw (a map whose toString isn't a function), so
 * every reader converts stored names through this.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function markerName(raw) {
  if (typeof raw === "string") return raw;
  if (isImmutableString(raw) && typeof raw.val === "string") return raw.val;
  return null;
}

/** A stored marker value's type as a string, or null when it has none.
 * @param {unknown} value
 * @returns {string | null}
 */
export const markerType = (value) =>
  value && typeof value === "object"
    ? markerName(/** @type {{ type?: unknown }} */ (value).type)
    : null;

/** The registry entry for a stored block marker type, or undefined.
 * @param {unknown} block
 * @returns {Readonly<NodeTypeEntry> | undefined}
 */
export const nodeType = (block) => {
  const name = markerName(block);
  return name === null ? undefined : BY_BLOCK.get(name);
};

/** Whether this build knows a stored block marker type.
 * @param {unknown} block
 * @returns {boolean}
 */
export const isKnownBlock = (block) => {
  const name = markerName(block);
  return name !== null && BY_BLOCK.has(name);
};

/** Marker types whose content is only text and line breaks. */
export const TEXT_CONTAINERS = Object.freeze(
  new Set(NODE_TYPES.filter((type) => type.kind === "text-container").map((type) => type.block)),
);

/** How a refusal names a node of `block`'s type.
 * @param {unknown} block
 * @returns {string}
 */
export const nodeLabel = (block) => nodeType(block)?.label ?? `a ${block} node`;

/** Whether `level` is a heading level the schema accepts.
 * @param {unknown} level
 * @returns {level is number}
 */
export const validHeadingLevel = (level) =>
  typeof level === "number" &&
  Number.isInteger(level) &&
  level >= HEADING_LEVELS.min &&
  level <= HEADING_LEVELS.max;

/** Whether `value` is a stored image or table-column alignment.
 * @param {unknown} value
 * @returns {value is Alignment}
 */
export const validAlignment = (value) =>
  typeof value === "string" && /** @type {readonly string[]} */ (ALIGNMENTS).includes(value);

/** Each node-creating operation, and for each block type it creates, what
 * the host checks first: `{ op: { block: { asset, view } } }`.
 * @type {Readonly<Record<string, Readonly<Record<string, InsertOperationTarget>>>>}
 */
export const INSERT_OPERATIONS = Object.freeze(
  (() => {
    /** @type {Record<string, Record<string, InsertOperationTarget>>} */
    const out = {};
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

/** The node-creating operation `name`, as `{ block: { asset, view } }`, or
 * undefined. Own keys only, so an op named `constructor` or `__proto__`
 * isn't one.
 * @param {unknown} name
 * @returns {Readonly<Record<string, InsertOperationTarget>> | undefined}
 */
export const insertOperation = (name) =>
  typeof name === "string" && Object.hasOwn(INSERT_OPERATIONS, name)
    ? INSERT_OPERATIONS[name]
    : undefined;

/** The block types operation `name` creates.
 * @param {unknown} name
 * @returns {string[]}
 */
export const insertedTypes = (name) => Object.keys(insertOperation(name) ?? {});

/** Every attribute set_node may change, by agent name: its spec and the block
 * types that hold it. One name has one spec across types.
 * @type {Readonly<Record<string, SettableAttrEntry>>}
 */
export const SETTABLE_ATTRS = Object.freeze(
  (() => {
    /** @type {Record<string, { spec: NodeAttrSpec; stored: string; blocks: string[] }>} */
    const out = {};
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

/** The settable attribute `name` on `block`, as `{ stored, spec }`, or
 * undefined.
 * @param {unknown} block
 * @param {string} name
 * @returns {{ stored: string; spec: NodeAttrSpec } | undefined}
 */
export function settableAttr(block, name) {
  const type = nodeType(block);
  if (!type) return undefined;
  for (const [stored, spec] of Object.entries(type.attrs))
    if (spec.set === "set_node" && (spec.agent ?? stored) === name) return { stored, spec };
  return undefined;
}

/** "task list items", "paragraphs and headings": how a refusal names a set of
 * block types.
 * @param {readonly string[]} blocks
 * @returns {string}
 */
export function pluralLabel(blocks) {
  const names = [...new Set(blocks.map((block) => nodeType(block)?.plural ?? `${block} nodes`))];
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

/** Block types a node of `block`'s type may become through set_node.
 * @param {unknown} block
 * @returns {string[]}
 */
export const retypeTargets = (block) => {
  const group = nodeType(block)?.retype;
  return group ? NODE_TYPES.filter((type) => type.retype === group).map((type) => type.block) : [];
};
