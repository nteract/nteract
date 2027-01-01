import { DATAFRAME_TITLE_MAX } from "../shared/dataset-assets.ts";
import { bindingOf } from "../shared/sources.ts";
import { validViewId } from "../shared/views.ts";
import { nodeAddresses } from "./addresses.ts";
import { readChildren, readKind } from "./native-read.ts";
import { orderedBlockIds } from "./order.ts";
import { surfaceRead } from "./page-surface-read.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type WordgardNode = import("./native-read.ts").WordgardNode;

export type PlaceholderTextWarning = {
  code: "placeholder_text";
  node_id: string;
  text: string;
  suggested_action: string;
};

/** At most this many placeholder paragraphs are named for one write. */
const MAX_WARNINGS = 16;
const MAX_TEXT = 200;
// The lines a read shows for a placed view and a source-bound dataframe
// (shared/views.ts viewLine, shared/dataset-assets.ts dataframeLine).
const VIEW_LINE = /^\[View: ([^\s\]]+)\]$/;
const DATAFRAME_LINE = /^\[Dataframe: ([^\]]+); source: ([^\s\]]+)(?: @ ([^\s\]]+))?\]$/;
const MAY_HOLD_LINE = /\[(?:View|Dataframe): /;

/** The node a read's line stands for, as insert_node takes it, or null. */
function lineNode(text: string): { type: "view" | "dataframe"; attrs: object } | null {
  const view_id = VIEW_LINE.exec(text)?.[1];
  if (view_id) return validViewId(view_id) ? { type: "view", attrs: { view_id } } : null;
  const [, title, source_id, revision] = DATAFRAME_LINE.exec(text) ?? [];
  const binding = bindingOf({ source_id, ...(revision && { revision }) });
  // eslint-disable-next-line no-control-regex
  if (!binding || title.length > DATAFRAME_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title))
    return null;
  // "Table" is what a read shows for a dataframe with no title.
  return { type: "dataframe", attrs: { binding, ...(title !== "Table" && { title }) } };
}

function placeholder(node: WordgardNode, node_id: string): PlaceholderTextWarning | null {
  if (readKind(node) !== "paragraph") return null;
  const children = readChildren(node);
  // Marked text, such as inline code, is prose about the line.
  if (children.length !== 1 || !children[0].isText || children[0].marks.length) return null;
  const text = String(children[0].param).trim();
  const insert = lineNode(text);
  if (!insert) return null;
  const operations = [
    { op: "insert_node", ...insert, after_node_id: node_id },
    { op: "delete_node", node_id },
  ].map((operation) => JSON.stringify(operation));
  return {
    code: "placeholder_text",
    node_id,
    text: text.slice(0, MAX_TEXT),
    suggested_action:
      `This paragraph is plain text, not a ${insert.type}: Markdown can't place one. In one edit_page batch, send ` +
      `${operations.join(" and then ")}. ` +
      (insert.type === "view"
        ? "If the view isn't saved yet, save it with set_view first."
        : "If the source isn't saved yet, save it with set_source first."),
  };
}

/**
 * Name each top-level paragraph that only repeats a read's line for a view or
 * dataframe, such as `[View: daily]`. With `touched`, only those nodes are
 * checked. Advisory: it never changes content or refuses a write.
 */
export function placeholderTextWarnings(
  doc: unknown,
  touched?: ReadonlySet<string>,
): PlaceholderTextWarning[] {
  const page = doc as import("@automerge/automerge/slim").Doc<PageDoc> | null | undefined;
  const warnings: PlaceholderTextWarning[] = [];
  if (!page?.blocks || touched?.size === 0) return warnings;
  let keys: string[];
  try {
    keys = orderedBlockIds(page);
  } catch {
    return warnings;
  }
  for (const key of keys) {
    // Most blocks hold no such line, and a block is costly to project.
    if (!MAY_HOLD_LINE.test(page.blocks[key]?.richText ?? "")) continue;
    try {
      const ids = nodeAddresses(page, key);
      if (touched && !ids.some((id) => id && touched.has(id))) continue;
      const { nodes } = surfaceRead(page.blocks[key]);
      if (ids.length !== nodes.length) continue;
      for (const [at, node] of nodes.entries()) {
        const id = ids[at];
        if (!id || (touched && !touched.has(id))) continue;
        const warning = placeholder(node, id);
        if (warning) warnings.push(warning);
        if (warnings.length === MAX_WARNINGS) return warnings;
      }
    } catch {
      // A block this build can't project gets no advice; later ones still do.
    }
  }
  return warnings;
}
