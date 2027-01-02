import { validAlignment } from "./node-registry.ts";
import { parseComponentParam } from "./component-nodes.ts";
import { calloutAttrsOf } from "./callout-nodes.ts";
import { computeTableLayout } from "./table-layout.ts";
// A read-only rendering of a Page the viewer can show before its WASM
// runtimes load and its first sync finishes. The host projects Wordgard's
// native read tree into the preview's stable tags and attributes. Each element is
// [tag, attributes, ...children] and each text run is a string. The viewer
// (viewer/PagePreview.tsx) builds elements from an allowlist; nothing here is
// HTML.
import { readChildren, readKind } from "./native-read.ts";
import { surfaceRead } from "./page-surface-read.ts";
import { orderedBlockIds } from "./order.ts";
import { MARK_REGISTRY, safeUrl, textColorAttributes } from "./marks.ts";
import { unknownNodeNotice } from "./richtext-notices.ts";
import { Leaf, Mark } from "wordgard/doc";
import {
  Code,
  Emphasis,
  PagesForeignMarks,
  PagesHighlight,
  PagesTextColor,
  PagesLink,
  Strikethrough,
  Strong,
} from "./wordgard-doc.ts";

export type PageAutomergeDoc = import("@automerge/automerge/slim").Doc<
  import("../types/pages.d.ts").PageDoc
>;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type WordgardNode = import("./native-read.ts").WordgardNode;
export type ReadAttrs = import("./native-read.ts").ReadAttrs;
export type PreviewElement = [string, Record<string, unknown>, ...unknown[]];
export type PreviewNode = string | PreviewElement;
export type PreviewOverrides = {
  node?: (
    node: WordgardNode,
    children: () => PreviewNode[],
    attrs: ReadAttrs,
  ) => PreviewNode[] | undefined;
  mark?: (mark: Mark<unknown>, content: PreviewNode[]) => PreviewNode[] | undefined;
};
export type PreviewBlock = { id: string; content: PreviewNode[] };
export type PagePreview = { title: string; blocks: PreviewBlock[]; truncated: boolean };

/** The most UTF-8 bytes the serialized preview may take. */
export const PREVIEW_MAX_BYTES = 256 * 1024;

const MARKS: Map<unknown, string> = new Map([
  [PagesLink, "link"],
  [Emphasis.type, "em"],
  [Strong.type, "strong"],
  [Strikethrough.type, "strike"],
  [PagesHighlight, "highlight"],
  [PagesTextColor, "color"],
  [Code.type, "code"],
  [PagesForeignMarks, "foreign"],
] as [unknown, string][]);

const MARK_RANK: Map<string, number> = new Map(
  [...MARK_REGISTRY.marks.map(({ name }) => name), "foreign"].map((name, index) => [name, index]),
);

const TAGS: Record<string, string> = {
  paragraph: "p",
  blockquote: "blockquote",
  aside: "aside",
  "bullet-list": "ul",
  "table-row": "tr",
  "horizontal-rule": "hr",
  "hard-break": "br",
};

/**
 * One Wordgard read node as preview JSON. `overrides.node(node,
 * children, attrs)` may return a replacement array, where `children()`
 * renders its content with the same overrides; `overrides.mark(mark,
 * content)` may return a replacement for a mark's wrapper. Returning
 * undefined keeps the preview rendering. Cards (page-card.ts) use them.
 * Metadata is the native reader's private map of stored scalar attributes.
 */
export function renderNode(
  node: WordgardNode,
  overrides?: PreviewOverrides,
  metadata?: WeakMap<WordgardNode, ReadAttrs>,
): PreviewNode[] {
  if (node.isText) {
    let content: PreviewNode[] = [node.param as string];
    const marks = [...node.marks].sort(
      (a, b) =>
        (MARK_RANK.get(MARKS.get(b.type) ?? "") ?? 0) -
        (MARK_RANK.get(MARKS.get(a.type) ?? "") ?? 0),
    );
    for (const mark of marks) {
      const replaced = overrides?.mark?.(mark, content);
      if (replaced) {
        content = replaced;
        continue;
      }
      const name = MARKS.get(mark.type);
      if (name === "link") {
        const { href, title } = mark.value as { href?: unknown; title?: unknown };
        content = safeUrl(href)
          ? [["a", { href, ...(title != null && { title }) }, ...content]]
          : [["span", {}, ...content]];
      } else if (name === "highlight")
        content = [["mark", { "data-highlight": mark.value }, ...content]];
      else if (name === "color") content = [["span", textColorAttributes(mark.value), ...content]];
      else if (name === "foreign") content = [["span", { "data-unknown-mark": true }, ...content]];
      else if (name) content = [[name === "strike" ? "s" : name, {}, ...content]];
    }
    return content;
  }

  const children = (): PreviewNode[] => {
    const out: PreviewNode[] = [];
    const nodes = readChildren(node);
    for (let i = 0; i < nodes.length; i++) {
      let child = nodes[i];
      if (child.isText) {
        let text = child.param as string;
        while (nodes[i + 1]?.isText && Mark.sameSet(child.marks, nodes[i + 1].marks))
          text += (nodes[++i] as Leaf).param as string;
        if (text !== child.param) child = Leaf.text(text, child.marks);
      }
      out.push(...renderNode(child, overrides, metadata));
    }
    return out;
  };
  const attrs = metadata?.get(node) ?? {};
  const replaced = overrides?.node?.(node, children, attrs);
  if (replaced) return replaced;
  const kind = readKind(node);
  if (kind && TAGS[kind]) return [[TAGS[kind], {}, ...children()]];
  switch (kind) {
    case "heading":
      return [[`h${node.tag.param}`, {}, ...children()]];
    case "inline-math":
      return [["span", {}, String(node.tag.param)]];
    // Named so the loading Page can hold the space its figure takes.
    case "component": {
      const component = parseComponentParam((node as Leaf).param);
      return component ? [["span", { "data-component": component.name }]] : [];
    }
    case "display-math":
      return [["p", {}, ...children()]];
    case "code-block":
      return [["pre", {}, ["code", {}, ...children()]]];
    case "callout": {
      const { tone, icon } = calloutAttrsOf(node);
      return [
        [
          "div",
          {
            "data-pages-callout": "true",
            "data-callout-tone": tone ?? "neutral",
            ...(icon ? { "data-callout-icon": icon } : {}),
          },
          ...(icon === "none"
            ? []
            : [["span", { "data-callout-badge": "true", "aria-hidden": "true" }]]),
          ["div", { "data-callout-content": "true" }, ...children()],
        ],
      ];
    }
    case "ordered-list":
      return [["ol", node.tag.param === 1 ? {} : { start: node.tag.param }, ...children()]];
    case "task-list":
      return [["ul", { "data-task-list": "true" }, ...children()]];
    case "list-item": {
      const { checked } = attrs;
      return typeof checked === "boolean"
        ? [
            [
              "li",
              { "data-task-checked": String(checked) },
              [
                "input",
                {
                  type: "checkbox",
                  ...(checked && { checked: "" }),
                  disabled: "",
                  contenteditable: "false",
                  "aria-label": "Task completed",
                },
              ],
              ["div", {}, ...children()],
            ],
          ]
        : [["li", {}, ...children()]];
    }
    case "table": {
      const layout = computeTableLayout(node);
      const tableAttrs: Record<string, string> = {};
      if (layout.minWidthPx > 0) tableAttrs["data-table-min-width"] = String(layout.minWidthPx);
      if (layout.prefersWide) tableAttrs["data-table-prefers-wide"] = "true";
      const rows = children();
      // Mark row 0 cells as table headers and apply inferred numeric alignment
      // to unaligned cells so the preview matches Wordgard without changing
      // stored markers.
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!Array.isArray(row) || row[0] !== "tr") continue;
        for (let i = 2; i < row.length; i++) {
          const cell = row[i];
          if (!Array.isArray(cell) || (cell[0] !== "td" && cell[0] !== "th")) continue;
          const cellAttrs =
            cell[1] && typeof cell[1] === "object" && !Array.isArray(cell[1])
              ? (cell[1] as Record<string, unknown>)
              : {};
          const defaultAlign =
            cellAttrs["data-align"] == null ? layout.columns[i - 2]?.defaultAlign : undefined;
          if (r !== 0 && !defaultAlign) continue;
          row[i] = [
            cell[0],
            {
              ...cellAttrs,
              ...(r === 0 && { "data-table-header": "true" }),
              ...(defaultAlign && { "data-align": defaultAlign }),
            },
            ...cell.slice(2),
          ];
        }
      }
      const cols: PreviewElement[] = layout.columns.map((col) => [
        "col",
        { "data-col-width": String(col.widthPct) },
      ]);
      const tableChildren: PreviewNode[] = cols.length
        ? [
            ["colgroup", {}, ...cols],
            ["tbody", {}, ...rows],
          ]
        : [["tbody", {}, ...rows]];
      return [["table", tableAttrs, ...tableChildren]];
    }
    case "table-cell":
    case "table-header":
      return [
        [
          kind === "table-cell" ? "td" : "th",
          attrs.align == null ? {} : { "data-align": attrs.align },
          ...children(),
        ],
      ];
    case "image": {
      const param = (node as Leaf).param as {
        src?: unknown;
        alt?: unknown;
        title?: unknown;
        dark_src?: unknown;
        align?: unknown;
      };
      const { src, alt, title, dark_src } = param;
      if (!safeUrl(src)) return [["span", {}, "Image omitted"]];
      return [
        [
          "img",
          {
            src,
            alt: alt ?? "",
            ...(validAlignment(param.align) && { "data-image-align": param.align }),
            ...(title != null && { title }),
            ...(dark_src != null && safeUrl(dark_src) && { dark_src }),
          },
        ],
      ];
    }
    case "dataframe": {
      const { media_type, title } = (node as Leaf).param as {
        media_type?: unknown;
        title?: unknown;
      };
      // Scalar titles are not DOM specs. Zero means no caption; unsupported
      // title shapes fail closed rather than constructing elements.
      if (title != null && typeof title !== "string" && title !== 0)
        throw Error("Unreadable dataframe title");
      return [
        [
          "figure",
          media_type == null ? {} : { "data-dataframe": media_type },
          ...(title === 0 ? [] : [(title ?? "Dataframe") as string]),
        ],
      ];
    }
    // A figure naming the view, as the editor draws a view it has no chart
    // for. The chart reads the view's own document.
    case "view": {
      const { view_id } = (node as Leaf).param as { view_id?: unknown };
      if (typeof view_id !== "string") throw Error("Unreadable view id");
      return [["figure", { "data-view": view_id }, view_id]];
    }
    case "unknown":
      return [["div", { "data-unknown-block": "true" }, ...children()]];
    case "unknown-inline":
      return [unknownNodeNotice(String(((node as Leaf).param as { type?: unknown }).type ?? ""))];
    default:
      return children();
  }
}

/**
 * One block's preview content, or null when it can't be rendered.
 */
export function blockPreview(
  block: import("@automerge/automerge/slim").Doc<{ richText: string }>,
): PreviewNode[] | null {
  try {
    const { nodes, metadata } = surfaceRead(block);

    const out: PreviewNode[] = [];
    for (const child of nodes) out.push(...renderNode(child, undefined, metadata));
    return out;
  } catch {
    return null;
  }
}

const encoder = new TextEncoder();
/**
 * UTF-8 bytes of a string, as a response body carries it.
 */
const utf8 = (text: string) => encoder.encode(text).length;
/**
 * The serialized preview. Its fields and their order are the response shape.
 */
const serialize = (title: string, blocks: PreviewBlock[], truncated: boolean) =>
  JSON.stringify({ title, blocks, truncated });

/**
 * The longest prefix of `title`, by code point, whose envelope fits `budget`.
 */
function fittingTitle(title: string, budget: number): string {
  const points = Array.from(title);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8(serialize(points.slice(0, mid).join(""), [], true)) <= budget) low = mid;
    else high = mid - 1;
  }
  return points.slice(0, low).join("");
}

/**
 * The Page's title and as many blocks as fit, in order. The UTF-8 length of
 * JSON.stringify(result) is at most `maxBytes`, counting the title, block ids
 * and JSON punctuation. Blocks stop at the first one that doesn't fit or can't
 * be rendered; a title too long for the budget is cut at a code point.
 * `truncated` says whether anything was left out.
 */
export function pagePreview(
  doc: PageAutomergeDoc | PageDoc,
  { maxBytes = PREVIEW_MAX_BYTES }: { maxBytes?: number } = {},
): PagePreview {
  let title = String(doc.title ?? "");
  // The envelope with `truncated: false`, the longer of the two literals.
  const floor = utf8(serialize("", [], false));
  if (maxBytes < floor) throw new RangeError(`A preview needs at least ${floor} bytes`);
  let titleCut = false;
  if (utf8(serialize(title, [], false)) > maxBytes) {
    title = fittingTitle(title, maxBytes);
    titleCut = true;
  }

  const blocks: PreviewBlock[] = [];
  let bytes = utf8(serialize(title, [], false));
  let truncated = titleCut;
  for (const id of orderedBlockIds(doc)) {
    const content = blockPreview(doc.blocks[id]);
    if (!content) {
      truncated = true;
      break;
    }
    // One array element, plus the comma before it after the first.
    const size = utf8(JSON.stringify({ id, content })) + (blocks.length ? 1 : 0);
    if (bytes + size > maxBytes) {
      truncated = true;
      break;
    }
    bytes += size;
    blocks.push({ id, content });
  }
  return { title, blocks, truncated };
}
