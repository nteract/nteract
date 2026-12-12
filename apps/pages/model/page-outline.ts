// Live Table of Contents projection for a Page: headings and visual embeds
// (images, Mermaid diagrams, views/charts, dataframes) in document order.
// Projected on read from the Automerge document without storing TOC state,
// using the same slugger as model/heading-anchors.ts so heading anchors match.
import * as A from "@automerge/automerge/slim";
import { createAnchorSlugger } from "./heading-anchors.ts";
import { markerType } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";

export type PageOutlineHeadingItem = Readonly<{
  id: string;
  kind: "heading";
  blockId: string;
  ordinal: number;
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
  | { kind: "heading"; ordinal: number; level: number; text: string }
  | {
      kind: "visual";
      visualKind: PageOutlineVisualKind;
      ordinal: number;
      label: string;
      src?: string;
      darkSrc?: string;
      viewId?: string;
      sourceId?: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (value && typeof value === "object" && "val" in value && typeof value.val === "string") {
    const trimmed = value.val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function mermaidLabelFromText(source: string): string {
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const titleMatch = /^(?:title\s*:?\s+|%%\s*title\s*:\s*)(.+)$/i.exec(line);
    if (titleMatch?.[1]?.trim()) return titleMatch[1].trim();
    if (line.startsWith("%%")) continue;
    if (/^(?:flowchart|graph)\b/i.test(line)) return "Flowchart";
    if (/^sequenceDiagram\b/i.test(line)) return "Sequence diagram";
    if (/^stateDiagram/i.test(line)) return "State diagram";
    if (/^erDiagram\b/i.test(line)) return "ER diagram";
    if (/^classDiagram\b/i.test(line)) return "Class diagram";
    if (/^gantt\b/i.test(line)) return "Gantt chart";
    if (/^pie\b/i.test(line)) return "Pie chart";
    if (/^mindmap\b/i.test(line)) return "Mindmap";
    if (/^timeline\b/i.test(line)) return "Timeline";
    break;
  }
  return "Diagram";
}

/**
 * Extract headings and visual items from one block's Automerge richText spans
 * in document order. Heading ordinals match `headingsInSpans` / `headingElement`.
 * Visual ordinals are counted per `visualKind` within the block to match DOM
 * `querySelectorAll` ordinals inside `[data-block-id]`.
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

  let currentHeading: { kind: "heading"; ordinal: number; level: number; text: string } | null =
    null;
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
      if (currentHeading) currentHeading.text += chunk;
      if (currentMermaid) currentMermaid.text += chunk;
      continue;
    }
    if (span?.type !== "block") continue;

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
        const alt = nonEmptyString(attrs.alt);
        if (currentHeading) {
          if (alt) currentHeading.text += alt;
          continue;
        }
        const src = nonEmptyString(attrs.src);
        const darkSrc = nonEmptyString(attrs.dark_src);
        const label = alt ?? nonEmptyString(attrs.title) ?? "Image";
        items.push({
          kind: "visual",
          visualKind: "image",
          ordinal: ordinals.image++,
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
        level: Number(attrs.level) || 1,
        text: "",
      };
      items.push(currentHeading);
      continue;
    }

    if (type === "code-block") {
      const language = nonEmptyString(attrs.params ?? attrs.language)?.toLowerCase();
      if (language === "mermaid") {
        const item: Extract<RawBlockOutlineItem, { kind: "visual" }> = {
          kind: "visual",
          visualKind: "mermaid",
          ordinal: ordinals.mermaid++,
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
 * Map a participant's current `blockId` to the outline item that best
 * represents their location:
 * - If the block itself contains a visible outline item (preferring a visual
 *   when `includeVisuals` is true and the block has no heading, or the block's
 *   first item), return that item's `id`.
 * - Otherwise return the nearest preceding heading in document order (or the
 *   nearest preceding visible item if no heading precedes it).
 */
export function outlineItemForBlock(
  entries: readonly PageOutlineItem[],
  blockOrder: readonly string[],
  blockId: string | null | undefined,
  { includeVisuals = true }: { includeVisuals?: boolean } = {},
): string | null {
  if (!blockId || entries.length === 0) return null;
  const visible = includeVisuals ? entries : entries.filter((entry) => entry.kind === "heading");
  if (visible.length === 0) return null;

  const exact = visible.find((entry) => entry.blockId === blockId);
  if (exact) return exact.id;

  const targetRank = blockOrder.indexOf(blockId);
  if (targetRank === -1) return null;

  const rankByBlock = new Map<string, number>();
  blockOrder.forEach((id, index) => rankByBlock.set(id, index));

  let precedingHeading: string | null = null;
  let precedingAny: string | null = null;
  for (const entry of visible) {
    const rank = rankByBlock.get(entry.blockId);
    if (rank === undefined || rank > targetRank) break;
    precedingAny = entry.id;
    if (entry.kind === "heading") precedingHeading = entry.id;
  }

  return precedingHeading ?? precedingAny ?? visible[0]?.id ?? null;
}
