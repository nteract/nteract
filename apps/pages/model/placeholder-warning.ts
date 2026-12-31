import { VIEW_ID_PATTERN } from "../shared/views.ts";
import { addressIndex, nodeAddresses } from "./addresses.ts";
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
const VIEW_LINE = new RegExp(`^\\[View: (${VIEW_ID_PATTERN.replace(/^\^|\$$/g, "")})\\]$`);
const DATAFRAME_LINE = /^\[Dataframe: .+; source: \S+(?: @ \S+)?\]$/;

function placeholder(node: WordgardNode, node_id: string): PlaceholderTextWarning | null {
  if (readKind(node) !== "paragraph") return null;
  const children = readChildren(node);
  // Marked text, such as inline code, is prose about the line.
  if (children.length !== 1 || !children[0].isText || children[0].marks.length) return null;
  const text = String(children[0].param).trim();
  const view = VIEW_LINE.exec(text);
  if (!view && !DATAFRAME_LINE.test(text)) return null;
  const type = view ? "view" : "dataframe";
  const attrs = view ? `{"view_id":"${view[1]}"}` : '{"binding":{"source_id":"<source_id>"}}';
  return {
    code: "placeholder_text",
    node_id,
    text: text.slice(0, MAX_TEXT),
    suggested_action:
      `This paragraph is plain text, not a ${type}: Markdown can't place one. In one edit_page batch, send ` +
      `{"op":"insert_node","type":"${type}","attrs":${attrs},"after_node_id":"${node_id}"} and then ` +
      `{"op":"delete_node","node_id":"${node_id}"}.` +
      (view ? " If the view isn't saved yet, save it with set_view first." : ""),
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
  try {
    let keys = orderedBlockIds(page);
    if (touched) {
      const index = addressIndex(page);
      const holding = new Set([...touched].map((id) => index.find(id)?.key));
      keys = keys.filter((key) => holding.has(key));
    }
    for (const key of keys) {
      const { nodes } = surfaceRead(page.blocks[key]);
      const ids = nodeAddresses(page, key);
      if (ids.length !== nodes.length) continue;
      for (const [at, node] of nodes.entries()) {
        const id = ids[at];
        if (!id || (touched && !touched.has(id))) continue;
        const warning = placeholder(node, id);
        if (warning) warnings.push(warning);
        if (warnings.length === MAX_WARNINGS) return warnings;
      }
    }
  } catch {
    // Content this build can't project gets no advice; the write stands.
  }
  return warnings;
}
