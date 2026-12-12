// Live Table of Contents projection for a Page: headings in document order
// with UTF-16 `offset` tracking and anchors matching model/heading-anchors.ts.
// Projected on read from the Automerge document without storing TOC state.
import * as A from "@automerge/automerge/slim";
import { createAnchorSlugger } from "./heading-anchors.ts";
import { markerType } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";

export type PageOutlineItem = Readonly<{
  id: string;
  blockId: string;
  ordinal: number;
  offset: number;
  level: number;
  text: string;
  anchor: string;
}>;

export type PageOutlineDoc = {
  blocks?: Record<string, import("./order.ts").OrderedBlock>;
};

type RawBlockHeading = {
  ordinal: number;
  offset: number;
  level: number;
  text: string;
};

function rawString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "val" in value && typeof value.val === "string") {
    return value.val;
  }
  return "";
}

/**
 * Extract headings from one block's Automerge richText spans in document order,
 * tracking each heading's UTF-16 `offset` in `richText`. Ordinals and raw text
 * match `headingsInSpans` / `headingElement`.
 */
export function outlineHeadingsInSpans(
  spans: readonly A.Span[] | null | undefined,
): RawBlockHeading[] {
  const items: RawBlockHeading[] = [];
  let ordinal = 0;
  let offset = 0;
  let currentHeading: RawBlockHeading | null = null;

  for (const span of spans ?? []) {
    if (span?.type === "text") {
      const chunk = String(span.value ?? "");
      offset += chunk.length;
      if (currentHeading) currentHeading.text += chunk;
      continue;
    }
    if (span?.type !== "block") continue;

    const itemOffset = offset;
    offset += 1;

    const value = (span.value ?? {}) as Record<string, unknown>;
    const attrs = (value.attrs ?? {}) as Record<string, unknown>;

    if (value.isEmbed) {
      if (!currentHeading) continue;
      const embedType = markerType(value);
      if (embedType === "hard-break") {
        currentHeading.text += " ";
      } else if (embedType === "image") {
        // Match model/heading-anchors.ts verbatim so slugs never diverge.
        currentHeading.text += rawString(attrs.alt);
      }
      continue;
    }

    currentHeading = null;
    if (markerType(value) === "heading") {
      currentHeading = {
        ordinal: ordinal++,
        offset: itemOffset,
        level: Number(attrs.level) || 1,
        text: "",
      };
      items.push(currentHeading);
    }
  }

  return items;
}

const rawByBlock: WeakMap<object, RawBlockHeading[]> = new WeakMap();
const outlineByDoc: WeakMap<object, readonly PageOutlineItem[]> = new WeakMap();

function blockHeadings(block: import("./order.ts").OrderedBlock): RawBlockHeading[] {
  let cached = rawByBlock.get(block);
  if (!cached) {
    cached = outlineHeadingsInSpans(A.spans(block as A.Doc<unknown>, ["richText"]));
    try {
      rawByBlock.set(block, cached);
    } catch {
      // Uncacheable block object.
    }
  }
  return cached;
}

/**
 * Project the live heading outline for a Page in document order. Cached per
 * Automerge document version; unchanged blocks reuse their cached span scan.
 */
export function pageOutline(doc: PageOutlineDoc | null | undefined): readonly PageOutlineItem[] {
  if (!doc?.blocks) return [];
  const cached = outlineByDoc.get(doc);
  if (cached) return cached;

  const slug = createAnchorSlugger();
  const entries: PageOutlineItem[] = [];

  for (const blockId of orderedBlockIds(doc)) {
    const block = doc.blocks[blockId];
    for (const raw of blockHeadings(block)) {
      const text = raw.text.trim();
      const anchor = slug(raw.text);
      entries.push(
        Object.freeze({
          id: `h:${blockId}:${raw.ordinal}`,
          blockId,
          ordinal: raw.ordinal,
          offset: raw.offset,
          level: raw.level,
          text: text || "Untitled section",
          anchor,
        }),
      );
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
 * within that block) to the nearest preceding heading in document order.
 */
export function outlineItemForBlock(
  entries: readonly PageOutlineItem[],
  blockOrder: readonly string[],
  blockId: string | null | undefined,
  { caretOffset = null }: { caretOffset?: number | null } = {},
): string | null {
  if (!blockId || entries.length === 0) return null;

  const inBlock = entries.filter((entry) => entry.blockId === blockId);
  if (inBlock.length > 0) {
    if (typeof caretOffset === "number" && Number.isFinite(caretOffset)) {
      let preceding: PageOutlineItem | null = null;
      for (const entry of inBlock) {
        if (entry.offset > caretOffset) break;
        preceding = entry;
      }
      if (preceding) return preceding.id;
    } else {
      return inBlock[0].id;
    }
  }

  const targetRank = blockOrder.indexOf(blockId);
  if (targetRank === -1) return inBlock[0]?.id ?? null;

  const rankByBlock = new Map<string, number>();
  blockOrder.forEach((id, index) => rankByBlock.set(id, index));

  let precedingHeading: string | null = null;
  for (const entry of entries) {
    const rank = rankByBlock.get(entry.blockId);
    if (rank === undefined || rank >= targetRank) break;
    precedingHeading = entry.id;
  }

  return precedingHeading ?? inBlock[0]?.id ?? entries[0]?.id ?? null;
}
