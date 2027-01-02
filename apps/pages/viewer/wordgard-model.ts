// The editor's view of the Pages document model. The schema, node and mark
// types and the span codec live in model/wordgard-doc.ts, which the Worker
// shares; this module re-exports them and adds the editor's DOM-only helpers.
import { parseAssetPath, readDataframe } from "../shared/dataset-assets.ts";
import { isMentionComponent } from "../model/component-catalog.ts";
import { DATAFRAME_ATTR, plainAttrs } from "../model/wordgard-doc.ts";
import { VIEW_ATTR } from "../shared/views.ts";
import {
  breakPastedCellBlocks,
  dropEmptyPastedHeadings,
  highlightDocsBackgrounds,
  normalizePastedHTML,
  squarePastedTables,
  unwrapPastedAsides,
} from "./clipboard-html.ts";
import { COPY_ATTR, stripCopyMarkers } from "./copy-registry.ts";

export * from "../model/wordgard-doc.ts";

export type ForeignDataframeRef = { src: string; pageId: string; assetId: string };

/**
 * The stored attrs a pasted figure carries, or null when they aren't a
 * dataframe this build reads.
 */
function figureAttrs(figure: Element): Record<string, unknown> | null {
  try {
    const raw = figure.getAttribute(DATAFRAME_ATTR);
    if (raw === null) return null;
    const value = plainAttrs(JSON.parse(raw)) as Record<string, unknown> | null;
    return value && readDataframe(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The datasets of pasted dataframes that name another Page than `pageId`,
 * one entry per distinct src: `{ src, pageId, assetId }`.
 */
export function foreignDataframes(
  html: string | null | undefined,
  pageId: string | null | undefined,
  parser: DOMParser = new DOMParser(),
): ForeignDataframeRef[] {
  if (!pageId || !html?.includes(DATAFRAME_ATTR)) return [];
  const doc = parser.parseFromString(html, "text/html");

  const found: Map<string, ForeignDataframeRef> = new Map();
  for (const figure of doc.body.querySelectorAll(`figure[${DATAFRAME_ATTR}]`)) {
    const value = figureAttrs(figure);
    const src = typeof value?.src === "string" ? value.src : null;
    const path = src ? parseAssetPath(src) : null;
    if (src && path && path.pageId !== pageId && !found.has(src)) found.set(src, { src, ...path });
  }
  return [...found.values()];
}

/**
 * Copy HTML keeps a dataframe only when it names an asset on `pageId`. A
 * dataframe from another Page pastes as its title, because its asset isn't
 * readable here, unless `copied` maps its src to this Page's copy of the
 * same asset: then it keeps its attrs with that src.
 */
export function filterPastedDataframes(
  html: string,
  pageId: string | null | undefined,
  parser: DOMParser = new DOMParser(),
  copied: ReadonlyMap<string, string> = new Map(),
): string {
  if (!html.includes(DATAFRAME_ATTR) && !html.includes(COPY_ATTR)) return html;
  const doc = parser.parseFromString(html, "text/html");
  // A copy marker (copy-registry.ts) is never content.
  let changed = stripCopyMarkers(doc);
  for (const figure of doc.body.querySelectorAll(`figure[${DATAFRAME_ATTR}]`)) {
    const value = figureAttrs(figure);
    const src = typeof value?.src === "string" ? value.src : null;
    const path = src ? parseAssetPath(src) : null;
    if (value?.binding && pageId && figure.getAttribute("data-pages-source-page") === pageId)
      continue;
    if (path && pageId && path.pageId === pageId) continue;
    const local = src ? copied.get(src) : undefined;
    if (local && parseAssetPath(local)?.pageId === pageId) {
      figure.setAttribute(DATAFRAME_ATTR, JSON.stringify({ ...value, src: local }));
    } else {
      const text = doc.createElement("p");
      text.textContent = figure.textContent;
      figure.replaceWith(text);
    }
    changed = true;
  }
  return changed ? doc.body.innerHTML : html;
}

/**
 * Pasted or dropped HTML as a Page block reads it: <b> and <i> as bold and
 * italic, a Google Docs highlight as a highlight, no aside from outside
 * Pages, no empty heading, one cell for each position a spanning cell
 * covered, a line for each block in a table cell, and no dataframe from
 * another Page but those in `copied` (filterPastedDataframes).
 */
export const pastedPageHTML = (
  html: string,
  pageId: string | null | undefined,
  parser: DOMParser = new DOMParser(),
  copied?: ReadonlyMap<string, string>,
): string =>
  filterPastedDataframes(
    [
      normalizePastedHTML,
      highlightDocsBackgrounds,
      unwrapPastedAsides,
      dropEmptyPastedHeadings,
      squarePastedTables,
      breakPastedCellBlocks,
    ].reduce((value, filter) => filter(value, parser), html),
    pageId,
    parser,
    copied,
  );

/**
 * HTML with each view figure replaced by a paragraph of its text, for a
 * composer that can't hold a view.
 */
function viewsAsText(html: string, parser: DOMParser): string {
  if (
    !html.includes(VIEW_ATTR) &&
    !/data-pages-tex/i.test(html) &&
    !html.includes("data-pages-component") &&
    !html.includes("data-pages-callout")
  )
    return html;
  const doc = parser.parseFromString(html, "text/html");
  const figures = doc.body.querySelectorAll(`figure[${VIEW_ATTR}]`);
  for (const callout of [...doc.body.querySelectorAll("div[data-pages-callout]")].reverse()) {
    for (const control of callout.querySelectorAll(
      ":scope > .pages-callout-badge, :scope > .pages-callout-style-trigger",
    ))
      control.remove();
    const content = callout.querySelector(":scope > [data-callout-content]");
    callout.replaceWith(...(content ? content.childNodes : callout.childNodes));
  }
  for (const equation of doc.body.querySelectorAll("[data-pages-tex]")) {
    const tex = equation.getAttribute("data-pages-tex") ?? "";
    if (equation.localName === "div") {
      const p = doc.createElement("p");
      p.textContent = tex;
      equation.replaceWith(p);
    } else equation.replaceWith(doc.createTextNode(tex));
  }
  for (const node of doc.body.querySelectorAll("span[data-pages-component]")) {
    let keep = false;
    try {
      const parsed = JSON.parse(node.getAttribute("data-pages-component") ?? "") as unknown;
      keep =
        Array.isArray(parsed) && typeof parsed[0] === "string" && isMentionComponent(parsed[0]);
    } catch {
      keep = false;
    }
    if (!keep) node.replaceWith(doc.createTextNode(node.textContent ?? ""));
  }
  for (const figure of figures) {
    const text = doc.createElement("p");
    text.textContent = figure.textContent;
    figure.replaceWith(text);
  }
  return doc.body.innerHTML;
}

/**
 * Pasted HTML as the comment composer reads it: no aside from outside
 * Pages, and no dataframe or view.
 */
export const pastedCommentHTML = (html: string, parser: DOMParser = new DOMParser()): string =>
  viewsAsText(filterPastedDataframes(unwrapPastedAsides(html, parser), null, parser), parser);
