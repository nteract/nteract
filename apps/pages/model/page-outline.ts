// Live Table of Contents projection for a Page: headings and visual embeds
// (images, Mermaid diagrams, views/charts, dataframes) in document order.
// Projected on read from the Automerge document without storing TOC state,
// using the same slugger as model/heading-anchors.ts so heading anchors match.
import * as A from "@automerge/automerge/slim";
import { isDiagramLanguage } from "../shared/code-languages.ts";
import { createAnchorSlugger } from "./heading-anchors.ts";
import { markerType } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";

export type PageOutlineHeadingItem = Readonly<{
  id: string;
  kind: "heading";
  blockId: string;
  ordinal: number;
  offset: number;
  level: number;
  text: string;
  anchor: string;
}>;

export type PageOutlineVisualKind = "image" | "mermaid" | "view" | "dataframe";

export type PageOutlineVisualItem = Readonly<{
  id: string;
  kind: "visual";
  visualKind: PageOutlineVisualKind;
  blockId: string;
  ordinal: number;
  offset: number;
  label: string;
  src?: string;
  darkSrc?: string;
  viewId?: string;
  viewType?: string;
  sourceId?: string;
}>;

export type PageOutlineItem = PageOutlineHeadingItem | PageOutlineVisualItem;

export type PageOutlineDoc = {
  blocks?: Record<string, import("./order.ts").OrderedBlock>;
  views?: Record<string, { title?: unknown; view_type?: unknown } | null | undefined>;
  sources?: Record<string, { name?: unknown } | null | undefined>;
};

type RawBlockOutlineItem =
  | { kind: "heading"; ordinal: number; offset: number; level: number; text: string }
  | {
      kind: "visual";
      visualKind: PageOutlineVisualKind;
      ordinal: number;
      offset: number;
      label: string;
      src?: string;
      darkSrc?: string;
      viewId?: string;
      sourceId?: string;
    };

function rawString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "val" in value && typeof value.val === "string") {
    return value.val;
  }
  return "";
}

function nonEmptyString(value: unknown): string | undefined {
  const trimmed = rawString(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Linear-time title / diagram-kind extraction for Mermaid blocks. Avoids
 * backtracking regexes on long or malformed lines and supports frontmatter
 * `title:` headers, `title ...` directives, and `%% title: ...` comments.
 */
function mermaidLabelFromText(source: string): string {
  const lines = source.split("\n");
  let inFrontmatter = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    if (index === 0 && line === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line === "---") {
        inFrontmatter = false;
        continue;
      }
      if (line.toLowerCase().startsWith("title:")) {
        const title = line
          .slice(6)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (title) return title;
      }
      continue;
    }
    if (line.startsWith("%%")) {
      const rest = line.slice(2).trim();
      if (rest.toLowerCase().startsWith("title:")) {
        const title = rest.slice(6).trim();
        if (title) return title;
      }
      continue;
    }
    const lower = line.toLowerCase();
    if (lower.startsWith("title ") || lower.startsWith("title:")) {
      const title = line.slice(5).replace(/^:/, "").trim();
      if (title) return title;
    }
    const firstWord = lower.split(/\s+/, 1)[0] ?? "";
    if (firstWord === "flowchart" || firstWord === "graph") return "Flowchart";
    if (firstWord === "sequencediagram") return "Sequence diagram";
    if (firstWord.startsWith("statediagram")) return "State diagram";
    if (firstWord === "erdiagram") return "ER diagram";
    if (firstWord === "classdiagram") return "Class diagram";
    if (firstWord === "gantt") return "Gantt chart";
    if (firstWord === "pie") return "Pie chart";
    if (firstWord === "mindmap") return "Mindmap";
    if (firstWord === "timeline") return "Timeline";
    break;
  }
  return "Diagram";
}

/**
 * Extract headings and visual items from one block's Automerge richText spans
 * in document order, tracking each item's UTF-16 `offset` in `richText`.
 * Heading ordinals and raw text match `headingsInSpans` / `headingElement`.
 */
export function outlineItemsInSpans(
  spans: readonly A.Span[] | null | undefined,
): RawBlockOutlineItem[] {
  const items: RawBlockOutlineItem[] = [];
  const ordinals: Record<"heading" | PageOutlineVisualKind, number> = {
    heading: 0,
    image: 0,
    mermaid: 0,
    view: 0,
    dataframe: 0,
  };

  let offset = 0;
  let currentHeading: {
    kind: "heading";
    ordinal: number;
    offset: number;
    level: number;
    text: string;
  } | null = null;
  let currentMermaid: {
    item: Extract<RawBlockOutlineItem, { kind: "visual" }>;
    text: string;
  } | null = null;

  const flushMermaid = () => {
    if (!currentMermaid) return;
    currentMermaid.item.label = mermaidLabelFromText(currentMermaid.text);
    currentMermaid = null;
  };

  for (const span of spans ?? []) {
    if (span?.type === "text") {
      const chunk = String(span.value ?? "");
      offset += chunk.length;
      if (currentHeading) currentHeading.text += chunk;
      if (currentMermaid) currentMermaid.text += chunk;
      continue;
    }
    if (span?.type !== "block") continue;

    const itemOffset = offset;
    offset += 1;

    const value = (span.value ?? {}) as Record<string, unknown>;
    const attrs = (value.attrs ?? {}) as Record<string, unknown>;

    if (value.isEmbed) {
      const embedType = markerType(value);
      if (embedType === "hard-break") {
        if (currentHeading) currentHeading.text += " ";
        if (currentMermaid) currentMermaid.text += "\n";
        continue;
      }
      if (embedType === "image") {
        if (currentHeading) {
          // Match model/heading-anchors.ts verbatim so slugs never diverge.
          currentHeading.text += rawString(attrs.alt);
          continue;
        }
        const src = nonEmptyString(attrs.src);
        const darkSrc = nonEmptyString(attrs.dark_src);
        const label = nonEmptyString(attrs.alt) ?? nonEmptyString(attrs.title) ?? "Image";
        items.push({
          kind: "visual",
          visualKind: "image",
          ordinal: ordinals.image++,
          offset: itemOffset,
          label,
          ...(src ? { src } : {}),
          ...(darkSrc ? { darkSrc } : {}),
        });
      }
      continue;
    }

    currentHeading = null;
    flushMermaid();

    const type = markerType(value);
    if (type === "heading") {
      currentHeading = {
        kind: "heading",
        ordinal: ordinals.heading++,
        offset: itemOffset,
        level: Number(attrs.level) || 1,
        text: "",
      };
      items.push(currentHeading);
      continue;
    }

    if (type === "code-block") {
      if (isDiagramLanguage(rawString(attrs.params ?? attrs.language))) {
        const item: Extract<RawBlockOutlineItem, { kind: "visual" }> = {
          kind: "visual",
          visualKind: "mermaid",
          ordinal: ordinals.mermaid++,
          offset: itemOffset,
          label: "Diagram",
        };
        items.push(item);
        currentMermaid = { item, text: "" };
      }
      continue;
    }

    if (type === "view") {
      const viewId = nonEmptyString(attrs.view_id);
      const label = nonEmptyString(attrs.title) ?? "View";
      items.push({
        kind: "visual",
        visualKind: "view",
        ordinal: ordinals.view++,
        offset: itemOffset,
        label,
        ...(viewId ? { viewId } : {}),
      });
      continue;
    }

    if (type === "dataframe") {
      const binding = attrs.binding as Record<string, unknown> | undefined;
      const sourceId = nonEmptyString(binding?.source_id);
      const label = nonEmptyString(attrs.title) ?? "Table";
      items.push({
        kind: "visual",
        visualKind: "dataframe",
        ordinal: ordinals.dataframe++,
        offset: itemOffset,
        label,
        ...(sourceId ? { sourceId } : {}),
      });
    }
  }

  flushMermaid();
  return items;
}

const rawByBlock: WeakMap<object, RawBlockOutlineItem[]> = new WeakMap();
const outlineByDoc: WeakMap<object, readonly PageOutlineItem[]> = new WeakMap();

function blockOutlineItems(block: import("./order.ts").OrderedBlock): RawBlockOutlineItem[] {
  let cached = rawByBlock.get(block);
  if (!cached) {
    cached = outlineItemsInSpans(A.spans(block as A.Doc<unknown>, ["richText"]));
    try {
      rawByBlock.set(block, cached);
    } catch {
      // Uncacheable block object.
    }
  }
  return cached;
}

function defaultViewLabel(viewType: string | undefined): string {
  if (viewType === "vega-lite") return "Chart";
  if (viewType === "anywidget") return "Widget";
  return "View";
}

/**
 * Project the full live outline (headings + visual embeds) for a Page in
 * document order. Cached per Automerge document version; unchanged blocks
 * reuse their cached span scan.
 */
export function pageOutline(doc: PageOutlineDoc | null | undefined): readonly PageOutlineItem[] {
  if (!doc?.blocks) return [];
  const cached = outlineByDoc.get(doc);
  if (cached) return cached;

  const slug = createAnchorSlugger();
  const entries: PageOutlineItem[] = [];

  for (const blockId of orderedBlockIds(doc)) {
    const block = doc.blocks[blockId];
    for (const raw of blockOutlineItems(block)) {
      if (raw.kind === "heading") {
        const text = raw.text.trim();
        const anchor = slug(raw.text);
        entries.push(
          Object.freeze({
            id: `h:${blockId}:${raw.ordinal}`,
            kind: "heading",
            blockId,
            ordinal: raw.ordinal,
            offset: raw.offset,
            level: raw.level,
            text: text || "Untitled section",
            anchor,
          }),
        );
      } else {
        let label = raw.label;
        let viewType: string | undefined;
        if (raw.visualKind === "view" && raw.viewId) {
          const record = doc.views?.[raw.viewId];
          viewType = nonEmptyString(record?.view_type);
          const recordTitle = nonEmptyString(record?.title);
          if (label === "View") {
            label = recordTitle ?? defaultViewLabel(viewType);
          }
        } else if (raw.visualKind === "dataframe" && raw.sourceId && label === "Table") {
          const sourceName = nonEmptyString(doc.sources?.[raw.sourceId]?.name);
          if (sourceName) label = sourceName;
        }
        entries.push(
          Object.freeze({
            id: `v:${raw.visualKind}:${blockId}:${raw.ordinal}`,
            kind: "visual",
            visualKind: raw.visualKind,
            blockId,
            ordinal: raw.ordinal,
            offset: raw.offset,
            label,
            ...(raw.src ? { src: raw.src } : {}),
            ...(raw.darkSrc ? { darkSrc: raw.darkSrc } : {}),
            ...(raw.viewId ? { viewId: raw.viewId } : {}),
            ...(viewType ? { viewType } : {}),
            ...(raw.sourceId ? { sourceId: raw.sourceId } : {}),
          }),
        );
      }
    }
  }

  const frozen = Object.freeze(entries);
  try {
    outlineByDoc.set(doc, frozen);
  } catch {
    // Uncacheable document object.
  }
  return frozen;
}

/**
 * Map a participant's current `blockId` (and optional UTF-16 `caretOffset`
 * within that block) to the outline item that best represents their location:
 * - When the block holds multiple outline items and `caretOffset` is known,
 *   pick the nearest preceding item at or before `caretOffset` (preferring a
 *   heading when the caret is in prose past a visual, or the visual itself if
 *   the caret sits directly on its marker).
 * - Otherwise fall back to the block's first visible item, or the nearest
 *   preceding heading in document order.
 */
export function outlineItemForBlock(
  entries: readonly PageOutlineItem[],
  blockOrder: readonly string[],
  blockId: string | null | undefined,
  {
    includeVisuals = true,
    caretOffset = null,
  }: { includeVisuals?: boolean; caretOffset?: number | null } = {},
): string | null {
  if (!blockId || entries.length === 0) return null;
  const visible = includeVisuals ? entries : entries.filter((entry) => entry.kind === "heading");
  if (visible.length === 0) return null;

  const inBlock = visible.filter((entry) => entry.blockId === blockId);
  if (inBlock.length > 0) {
    if (typeof caretOffset === "number" && Number.isFinite(caretOffset)) {
      let precedingHeading: PageOutlineItem | null = null;
      let precedingAny: PageOutlineItem | null = null;
      for (const entry of inBlock) {
        if (entry.offset > caretOffset) break;
        precedingAny = entry;
        if (entry.kind === "heading") precedingHeading = entry;
      }
      if (precedingAny) {
        if (precedingAny.kind === "visual" && caretOffset <= precedingAny.offset + 1) {
          return precedingAny.id;
        }
        return (precedingHeading ?? precedingAny).id;
      }
    } else {
      return inBlock[0].id;
    }
  }

  const targetRank = blockOrder.indexOf(blockId);
  if (targetRank === -1) return inBlock[0]?.id ?? null;

  const rankByBlock = new Map<string, number>();
  blockOrder.forEach((id, index) => rankByBlock.set(id, index));

  let precedingHeading: string | null = null;
  let precedingAny: string | null = null;
  for (const entry of visible) {
    const rank = rankByBlock.get(entry.blockId);
    if (rank === undefined || rank >= targetRank) break;
    precedingAny = entry.id;
    if (entry.kind === "heading") precedingHeading = entry.id;
  }

  return precedingHeading ?? precedingAny ?? inBlock[0]?.id ?? visible[0]?.id ?? null;
}
