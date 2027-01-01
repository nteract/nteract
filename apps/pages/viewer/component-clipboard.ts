// Clipboard serialization for Pages inline components (`InlineComponent`).
//
// `InlineComponent`'s schema structure is an empty `<span data-pages-component>`,
// so Wordgard's default copy writes `""` in `text/plain` and an empty span in
// `text/html`. These extensions keep `data-pages-component` intact for live
// round-trip pastes into Pages while filling both `text/plain` and the copied
// `<span>` with what the open Page's viewer has drawn.
import { Token, type Slice } from "wordgard/doc";
import { Wordgard } from "wordgard/editor";
import {
  InlineComponent,
  formatComponentParam,
  parseComponentParam,
} from "../model/component-nodes.ts";
import type { ComponentShape } from "./component-data.ts";

export type DrawnComponentState =
  | { state: "waiting" }
  | { state: "drawn"; shape: ComponentShape }
  | { state: "unavailable"; message?: string };

export type HtmlParser = {
  parseFromString(string: string, type: DOMParserSupportedType): Document;
};

const defaultParser = (): HtmlParser =>
  typeof DOMParser === "function"
    ? new DOMParser()
    : {
        parseFromString(string: string) {
          const doc = document.implementation.createHTMLDocument("");
          doc.body.innerHTML = string;
          return doc;
        },
      };

/** Human-readable clipboard text for a drawn inline component shape. */
export function componentShapeClipboardText(shape: ComponentShape): string {
  // Sparklines draw an SVG with no text; reuse the accessible label Pages
  // already computes (column, count, min-max range, and latest value).
  if (shape.kind === "sparkline") return shape.label;
  // Mentions lose their pill and avatar outside Pages; normalize to `@Name`
  // so resolved names match unresolved `@user` / `@slug` fallbacks.
  if (shape.kind === "mention") return shape.text.startsWith("@") ? shape.text : `@${shape.text}`;
  return shape.text;
}

/** Human-readable clipboard text for a component's current viewer state. */
export function componentViewClipboardText(view: DrawnComponentState | null | undefined): string {
  if (!view || view.state === "waiting") return "";
  if (view.state === "unavailable") return "–";
  return componentShapeClipboardText(view.shape);
}

function sliceHasInlineComponent(slice: Slice): boolean {
  for (const tok of slice.content) {
    if (tok.tokenType !== Token.Type.Node) continue;
    if (tok.isLeaf) {
      if (tok.type === InlineComponent) return true;
      continue;
    }
    let found = false;
    tok.iterate((node) => {
      if (found) return false;
      if (node.type === InlineComponent) {
        found = true;
        return false;
      }
      return undefined;
    });
    if (found) return true;
  }
  return false;
}

/**
 * Plain-text serialization for a copied slice holding inline components, or
 * `null` when the slice has none so Wordgard's default serializer handles it.
 */
export function serializeComponentSliceText(
  slice: Slice,
  textForParam: (param: string) => string,
): string | null {
  if (!sliceHasInlineComponent(slice)) return null;
  return slice.textContent({
    blockSeparator: "\n\n",
    leafText: (leaf) => (leaf.type === InlineComponent ? textForParam(String(leaf.param)) : ""),
  });
}

/**
 * Populate each copied `span[data-pages-component]` with its currently drawn
 * text while keeping `data-pages-component` intact so pasting back into Pages
 * restores the live `InlineComponent` leaf.
 */
export function fillCopiedComponentHTML(
  html: string,
  textForParam: (param: string) => string,
  parser?: HtmlParser,
): string {
  if (!html.includes("data-pages-component")) return html;
  const doc = (parser ?? defaultParser()).parseFromString(html, "text/html");
  let changed = false;
  for (const span of doc.body.querySelectorAll("span[data-pages-component]")) {
    const raw = span.getAttribute("data-pages-component");
    if (raw === null) continue;
    const parsed = parseComponentParam(raw);
    if (!parsed) continue;
    const text = textForParam(formatComponentParam(parsed));
    if (!text) continue;
    span.textContent = text;
    changed = true;
  }
  return changed ? doc.body.innerHTML : html;
}

/** Wordgard clipboard output extensions for inline components. */
export const componentClipboardExtensions = (textForParam: (param: string) => string) => [
  Wordgard.clipboardTextSerializer.of((slice) => serializeComponentSliceText(slice, textForParam)),
  Wordgard.clipboardOutputHTMLFilter.of((html) => fillCopiedComponentHTML(html, textForParam)),
];
