// The body of a library grid card: a scaled, read-only rendering of the
// Page's card (model/page-card.ts), or a muted Page icon while
// there is none to show. The body is decoration: the card's link text is
// the Page title, so the body is aria-hidden and takes no pointer events.
//
// The card's JSON renders through PagePreview.tsx's allowlist in its inert
// mode: the card is one link, so links render as text, a task checkbox as a
// drawn box, and images not at all (a card holds placeholders instead).
// The content lays out at a reading width and is scaled down with
// `transform: scale()` (style.css, .page-card-scale), so every card shows
// the same small type whatever its width.
//
// A view's placeholder holds its view id; the card's `view_titles` names
// the view, and the placeholder shows that title (`titledViews`).
//
// A card whose Page has images for the same `card_hash` draws them over the
// JSON (PageCardImage.tsx). A card whose Page opens with a picture says so
// (`data-leads="image"`), for a surface that crops the capture's margins to
// the picture (library-home.css).
import { Fragment } from "react";
import { FileText } from "lucide-react";
import { previewNodes } from "./PagePreview.tsx";
import { PageCardImage, cardImageOf } from "./PageCardImage.tsx";

export type CardImageRef = import("./PageCardImage.tsx").CardImageRef;
export type PageCardData = {
  blocks: Array<{ id: string; content: unknown[] }>;
  image?: unknown;
  view_titles?: unknown;
};

/**
 * Card content with each view placeholder showing its view's title from
 * `titles` (`{ [view_id]: title }`) in place of its id. A view `titles`
 * doesn't name keeps its id, as does a card written before titles.
 */
export function titledViews(content: unknown, titles: unknown): unknown {
  if (!titles || typeof titles !== "object" || !Array.isArray(content)) return content;
  const named = titles as Record<string, unknown>;
  const walk = (node: unknown): unknown => {
    if (!Array.isArray(node)) return node;
    const [tag, attrs, ...children] = node;
    if (typeof tag !== "string") return node.map(walk);
    const view =
      (attrs as Record<string, unknown> | null)?.["data-card-placeholder"] === "view" &&
      typeof children[0] === "string"
        ? children[0]
        : null;
    if (view === null) return [tag, attrs, ...children.map(walk)];
    const title = Object.hasOwn(named, view) ? named[view] : undefined;
    return typeof title === "string" && title.trim() ? [tag, attrs, title] : node;
  };
  return content.map(walk);
}

/**
 * Whether card content opens with a picture: its first node, or that node's
 * first child at any depth, is the card's image placeholder
 * (model/page-card.ts).
 */
function leadsWithImage(content: unknown): boolean {
  let node = Array.isArray(content) ? content[0] : null;
  while (Array.isArray(node)) {
    const attrs = node[1];
    const own = attrs && typeof attrs === "object" && !Array.isArray(attrs);
    if (own && (attrs as Record<string, unknown>)["data-card-placeholder"] === "image") return true;
    node = node[own ? 2 : 1];
  }
  return false;
}

/**
 * @param props `priority`: the card is among the first in the grid; `onImageLoaded`
 * hears each card image's natural size (PageCardImage.tsx).
 */
export function PageCardPreview({
  card = null,
  priority = false,
  onImageLoaded,
}: {
  card?: PageCardData | null;
  priority?: boolean;
  onImageLoaded?: (image: CardImageRef, width: number, height: number) => void;
}) {
  if (!card?.blocks?.length) {
    return (
      <div className="index-card-preview" aria-hidden="true">
        <FileText className="index-card-placeholder" size={36} strokeWidth={1.5} />
      </div>
    );
  }
  const image = cardImageOf(card);
  return (
    <div
      className="index-card-preview page-card-preview"
      data-leads={leadsWithImage(card.blocks[0].content) ? "image" : undefined}
      aria-hidden="true"
    >
      <div className="page-card-scale">
        <div className="page-card-doc">
          {card.blocks.map((block) => (
            <Fragment key={block.id}>
              {previewNodes(titledViews(block.content, card.view_titles), block.id, {
                inert: true,
              })}
            </Fragment>
          ))}
        </div>
      </div>
      {image && <PageCardImage image={image} priority={priority} onLoaded={onImageLoaded} />}
    </div>
  );
}
