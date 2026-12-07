// The card shell: a Page's first screen drawn read-only with the editor's
// own widgets (wordgard-page-config.ts), offscreen, then rasterized into
// one image per theme for the library grid (card-capture.ts uploads them).
//
// The shell never copies the live editor, so no caret, selection, presence,
// comment highlight or toolbar can reach an image. It renders the blocks the
// JSON card holds (model/page-card.ts cardContent), cut to their first
// top-level nodes, in a same-origin iframe sized to the card. The iframe has
// the app's own stylesheets and its own root, so it can draw light and dark
// whatever this tab shows. It sits fixed at the viewport's corner with
// opacity 0 and no pointer events, so widgets that wait for the viewport
// still draw; dataframes load eagerly regardless. Charts draw from the
// session's view replicas and source store, the ones the live editor uses,
// so a chart the editor already holds costs the shell no new lookup.
//
// Drawing is two steps. `mountFirstScreen` renders one theme into the frame,
// waits for its widgets up to READY_MS and reports each first-screen widget
// (`FirstScreenWidget`). `rasterizeFirstScreen` turns a mounted shell into an
// image. `renderCardImages` composes them for both themes; a caller that
// must not store an unfinished picture passes `accept` to stop before the
// raster (card-backfill.ts). An executable view (module or anywidget) draws
// its title, unless the caller passes `snapshotRasterizer`: then it runs in
// its output frame and draws a snapshot. Only the backfill passes it.
//
// The rasterizer (modern-screenshot) loads with this module, which loads on
// the first capture, so neither grows the app's first download. Images are
// drawn at card size before they are inlined, and a cross-origin image is
// never drawn onto a canvas: it becomes a transparent pixel.
import * as A from "@automerge/automerge/slim";
import { Wordgard } from "wordgard/editor";
import { filter, firstValueFrom, from, fromEvent, interval, race, take, timer } from "rxjs";
import { cardContent } from "../model/page-card.ts";
import { textPath } from "../model/richtext-format.ts";
import { decode } from "./wordgard-model.ts";
import { readOnlyPageConfig, type SnapshotRasterizer } from "./wordgard-page-config.ts";
import { VIEW_EMBED_UNAVAILABLE } from "./wordgard-views.ts";
import { CARD_HEIGHT, CARD_SCALE, CARD_WIDTH, encodeCard } from "./card-raster.ts";

export type ScreenBudget = { nodes: number; text: number };
export type ShellBlock = { id: string; spans: A.Span[] };
export type CardTheme = "light" | "dark";
/** One widget on the first screen after mounting. `state` reuses the view
 * states (`data-view-state`, `viewSettled`): `waiting` means it had not
 * settled at the deadline. An executable view reports `snapshot` when it
 * drew from its frame, or `caption` when it drew only its title. */
export type FirstScreenWidget = {
  kind: "view" | "dataframe" | "diagram" | "image";
  id: string;
  state: "drawn" | "failed" | "blocked" | "waiting";
  message: string;
  renderer: "chart" | "snapshot" | "caption" | "sift" | "mermaid" | "image";
};
export type CardImage = { theme: CardTheme; blob: Blob; report: FirstScreenWidget[] };
/** `accept` declined a theme's mounted first screen: nothing was rasterized. */
export class CardDrawDeclined extends Error {
  declare reason: string;
  declare report: FirstScreenWidget[];
  constructor(reason: string, report: FirstScreenWidget[]) {
    super(`The card wasn't drawn: ${reason}`);
    this.name = "CardDrawDeclined";
    this.reason = reason;
    this.report = report;
  }
}

/** Top-level nodes and text the shell renders: well past one screen. */
const MAX_NODES = 24;
const MAX_TEXT = 4_000;
/** How long the shell waits for its diagrams, tables and images. */
const READY_MS = 10_000;
/** How long, after that, image decodes and the last layout may take. */
const SETTLE_MS = 2_000;
/** A dataframe has drawn when a cell holds data: Sift's header row and its
 * windowed placeholder rows and skeleton cells don't count. */
const DATA_CELL = ".sift-row:not(.sift-row-placeholder) .sift-cell:not(.sift-cell-skeleton)";
const TRANSPARENT =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// Card mode: no diagram or zoom controls, no scrollbars, no motion. The
// shell paints the grid card's background (`--card`) where the Page paints
// its own (`--background`), so an image matches the JSON card it replaces.
const CARD_CSS = `
:root { --background: var(--card); }
html, body { margin: 0; background: var(--card); }
.card-shell { box-sizing: border-box; width: ${CARD_WIDTH}px; height: ${CARD_HEIGHT}px;
  max-width: none; margin: 0; padding: 22px 30px; overflow: hidden; background: var(--card);
  color: var(--foreground); }
.card-shell article { max-width: none; margin: 0; padding: 0; background: transparent; }
.card-shell .page-block { margin: 0; }
.card-shell .wordgard-diagram-actions, .card-shell .pele-zoom,
.card-shell .wordgard-code-actions, .card-shell .wg-code-language { display: none !important; }
.card-shell .wordgard-diagram-canvas { padding-inline-end: 0 !important; overflow: hidden; }
.card-shell * { scrollbar-width: none; animation: none !important; transition: none !important; }
.card-shell ::-webkit-scrollbar { display: none; }
`;

/**
 * A block's spans, cut at a top-level node boundary once the shell has
 * `nodes` nodes or `text` characters, whichever comes first. A cut always
 * falls before a top-level block marker, so the prefix decodes as a valid
 * document; one long node is cut in its text at three times the budget.
 */
export function firstScreenSpans(
  spans: readonly A.Span[],
  budget: ScreenBudget = { nodes: MAX_NODES, text: MAX_TEXT },
): A.Span[] {
  const kept: A.Span[] = [];

  const topLevelBlock = (span: A.Span | undefined) => {
    if (span?.type !== "block") return false;
    const parents = span.value?.parents;
    return !(Array.isArray(parents) && parents.length > 0);
  };
  // A block a merge left opening with unmarked text has a paragraph there.
  if (spans.length && !topLevelBlock(spans[0])) budget.nodes--;
  for (const span of spans) {
    const topLevel = topLevelBlock(span);
    if (topLevel) {
      if (budget.nodes <= 0 || budget.text <= 0) break;
      budget.nodes--;
    }
    if (span.type === "text") {
      const value = String(span.value);
      if (budget.text < -2 * MAX_TEXT) break;
      const room = Math.max(0, budget.text + 2 * MAX_TEXT);
      kept.push(value.length > room ? { ...span, value: value.slice(0, room) } : span);
      budget.text -= value.length;
      continue;
    }
    kept.push(span);
  }
  return kept;
}

/**
 * The blocks the card shows, as spans for the shell, in card order.
 */
export function shellBlocks(doc: A.Doc<import("../types/pages.d.ts").PageDoc>): ShellBlock[] {
  const budget = { nodes: MAX_NODES, text: MAX_TEXT };

  const blocks: ShellBlock[] = [];
  for (const { id } of cardContent(doc).blocks) {
    if (budget.nodes <= 0 || budget.text <= 0) break;
    blocks.push({ id, spans: firstScreenSpans(A.spans(doc, textPath(id)), budget) });
  }
  return blocks;
}

/**
 * A hidden, same-origin iframe the size of the card, with the app's
 * stylesheets and the card's own.
 */
async function createFrame(document: Document, signal: AbortSignal): Promise<HTMLIFrameElement> {
  const frame = document.createElement("iframe");
  // Out of focus, find-in-page and the accessibility tree, whatever loads in it.
  frame.inert = true;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("title", "");
  frame.style.cssText = [
    "position:fixed",
    "left:0",
    "top:0",
    `width:${CARD_WIDTH}px`,
    `height:${CARD_HEIGHT}px`,
    "border:0",
    "opacity:0",
    "pointer-events:none",
    "z-index:-1",
    "contain:strict",
  ].join(";");
  document.body.append(frame);
  const inner = frame.contentDocument;
  if (!inner) {
    frame.remove();
    throw Error("Card frame has no document");
  }

  const links: Element[] = [];
  for (const node of document.querySelectorAll(
    'link[rel="stylesheet"], style, meta[name="pages-output-frame-url"], meta[name="pages-library-origin"]',
  )) {
    const copy = inner.importNode(node, true);
    if (copy.localName === "link") links.push(copy);
    inner.head.append(copy);
  }
  const style = inner.createElement("style");
  style.textContent = CARD_CSS;
  inner.head.append(style);
  await Promise.all(
    links.map(
      (link) =>
        new Promise((resolve) => {
          link.addEventListener("load", resolve, { once: true });
          link.addEventListener("error", resolve, { once: true });
          setTimeout(resolve, 3_000);
        }),
    ),
  );
  if (signal.aborted) {
    frame.remove();
    signal.throwIfAborted();
  }
  return frame;
}

/**
 * Wordgard editors have no destroy: a widget lets go of what it holds (a
 * view, a chart, a download) only when its editor element disconnects.
 * Removing the iframe doesn't disconnect the elements inside it, so the
 * shell empties the body itself before each theme and before it goes.
 */
function unmountShell(frame: HTMLIFrameElement) {
  frame.contentDocument?.body?.replaceChildren();
}

/**
 * Draw `blocks` in `frame` under `theme`; returns the shell. The previous
 * theme's widgets disconnect before the root changes theme, so they don't
 * redraw for it.
 */
function mountShell(
  frame: HTMLIFrameElement,
  {
    blocks,
    pageId,
    theme,
    views,
    sources,
    snapshotRasterizer = null,
  }: {
    blocks: readonly ShellBlock[];
    pageId: string;
    theme: CardTheme;
    views: Parameters<typeof readOnlyPageConfig>[0]["views"];
    sources: Parameters<typeof readOnlyPageConfig>[0]["sources"];
    snapshotRasterizer?: SnapshotRasterizer | null;
  },
): HTMLElement {
  const inner = frame.contentDocument;
  if (!inner) throw Error("Card frame has no document");
  unmountShell(frame);
  const root = inner.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.classList.toggle("light", theme !== "dark");
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const shell = inner.body.appendChild(inner.createElement("main"));
  shell.className = "workspace document card-shell";
  const article = shell.appendChild(inner.createElement("article"));
  for (const block of blocks) {
    const section = article.appendChild(inner.createElement("section"));
    section.className = "page-block";
    const wrap = section.appendChild(inner.createElement("div"));
    wrap.className = "rich-editor wordgard-editor";
    Wordgard.create({
      parent: wrap,
      doc: decode(block.spans).doc,
      config: [
        readOnlyPageConfig({
          pageId,
          eagerDataframes: true,
          views,
          sources,
          snapshotRasterizer,
        }),
        Wordgard.editorAttributes.of({ class: "wordgard-document" }),
      ],
    });
  }
  return shell;
}

const onScreen = (element: Element) => element.getBoundingClientRect().top < CARD_HEIGHT;

/**
 * Whether a view embed (wordgard-views.ts) is done: its chart finished
 * (vega-chart.ts `data-chart-status` past "drawing", drawn or in its error
 * state), or it shows a sentence that stays: a blocked view or data that
 * couldn't load (view-draw.ts), or a chart chunk that didn't load.
 */
export function viewSettled(embed: Element): boolean {
  if (embed.querySelector("[data-widget-caption]")) return true;
  const view = embed.querySelector(".pages-view") as HTMLElement | null;
  const state = view?.dataset.viewState;
  // An executable view drawn as its frame's snapshot image.
  if (state === "drawn" && view?.dataset.viewRenderer === "snapshot") return true;
  if (state === "blocked" || state === "failed") return true;
  if (state === "drawn" && view) {
    const chart = view.querySelector(
      ".pages-view-chart:not([hidden]) .pages-chart",
    ) as HTMLElement | null;
    return !!chart && chart.dataset.chartStatus !== "drawing";
  }
  const status = embed.querySelector(":scope > .wordgard-view-status");
  return status?.textContent === VIEW_EMBED_UNAVAILABLE;
}

/**
 * Whether every widget on the first screen has drawn or given up.
 */
function widgetsDrawn(shell: Element): boolean {
  for (const embed of shell.querySelectorAll(".wordgard-view-embed"))
    if (onScreen(embed) && !viewSettled(embed)) return false;
  for (const diagram of shell.querySelectorAll(".wordgard-diagram")) {
    if (!onScreen(diagram)) continue;
    const status = diagram.querySelector(":scope > p[role=status]");
    if (
      !diagram.querySelector(".wordgard-diagram-canvas > svg") &&
      !/unavailable/i.test(status?.textContent ?? "")
    )
      return false;
  }
  for (const table of shell.querySelectorAll(".wordgard-dataframe-table")) {
    if (!onScreen(table)) continue;
    const canvas = table.querySelector(".wordgard-dataframe-canvas");
    const status = table.querySelector(".wordgard-dataframe-body > p") as HTMLElement | null;
    const failed =
      status && !status.hidden && /unavailable|can't show/i.test(status.textContent ?? "");
    if (!failed && !canvas?.querySelector(DATA_CELL)) return false;
  }
  return true;
}

/**
 * Wait (bounded) for the first screen's widgets and images. A widget still
 * drawing at the deadline is captured as it is.
 */
async function widgetsReady(shell: Element, signal: AbortSignal) {
  await firstValueFrom(
    race(
      interval(50).pipe(filter(() => signal.aborted || widgetsDrawn(shell))),
      timer(READY_MS),
    ).pipe(take(1)),
  );
  signal.throwIfAborted();
  // Image decodes, then two frames so the last layout (a table's rows, a
  // diagram's fit) lands. Bounded: a stalled image is captured as it is.
  await firstValueFrom(
    race(
      from(
        Promise.all(
          [...shell.querySelectorAll("img")]
            .filter(onScreen)
            .map((img) => img.decode().catch(() => {})),
        ).then(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        ),
      ),
      fromEvent(signal, "abort"),
      timer(SETTLE_MS),
    ).pipe(take(1)),
  );
  signal.throwIfAborted();
}

/**
 * Inline an image at the size the card draws it. modern-screenshot asks this
 * for each image URL it embeds; a cross-origin URL gets a transparent pixel,
 * and so does an image below the first screen.
 */
function cardImageFetch(shell: Element, origin: string): (url: string) => Promise<string | false> {
  return async (url) => {
    let target: URL;
    try {
      target = new URL(url, origin);
    } catch {
      return TRANSPARENT;
    }
    if (target.protocol === "data:") return false;
    if (target.origin !== origin) return TRANSPARENT;
    const img = [...shell.querySelectorAll("img")].find(
      (candidate) => candidate.currentSrc === target.href || candidate.src === target.href,
    );
    if (!img) return TRANSPARENT;
    if (!onScreen(img) || !img.naturalWidth) return TRANSPARENT;
    const rect = img.getBoundingClientRect();
    const canvas = shell.ownerDocument.createElement("canvas");
    canvas.width = Math.max(1, Math.min(img.naturalWidth, Math.round(rect.width * CARD_SCALE)));
    canvas.height = Math.max(1, Math.min(img.naturalHeight, Math.round(rect.height * CARD_SCALE)));
    const context = canvas.getContext("2d");
    if (!context) return TRANSPARENT;
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  };
}

/**
 * Run `work` when the main thread is idle, or after `ms` at the latest.
 */
function whenIdle(ms: number = 2_000): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function")
      requestIdleCallback(() => resolve(), { timeout: ms });
    else setTimeout(resolve, 0);
  });
}

/**
 * Light and dark images of `doc`'s first screen: `[{ theme, blob }]`, each
 * CARD_WIDTH×CARD_HEIGHT CSS pixels at CARD_SCALE (card-raster.ts), encoded
 * by encodeCard. Stops when `signal`
 * aborts. Each rasterization is measured as `pages-card-capture`. `views`
 * and `sources` are the session's (session.ts `views`, `pageSources`);
 * without them a view node draws as its inert figure.
 */
/** The view embed's own widget: state and message from what it shows. */
function viewWidget(embed: HTMLElement): FirstScreenWidget {
  const id = embed.dataset.viewId ?? "";
  const caption = embed.querySelector("[data-widget-caption]");
  if (caption)
    return {
      kind: "view",
      id,
      state: "drawn",
      message: caption.textContent ?? "",
      renderer: "caption",
    };
  const view = embed.querySelector(".pages-view") as HTMLElement | null;
  const state = view?.dataset.viewState;
  const status = embed.querySelector(":scope > .wordgard-view-status");
  const message = (
    view?.querySelector("[role=status], p")?.textContent ??
    status?.textContent ??
    ""
  )
    .trim()
    .slice(0, 200);
  const renderer = view?.dataset.viewRenderer === "snapshot" ? "snapshot" : "chart";
  if (state === "blocked" || state === "failed")
    return { kind: "view", id, state, message, renderer };
  if (status?.textContent === VIEW_EMBED_UNAVAILABLE)
    return { kind: "view", id, state: "failed", message, renderer: "chart" };
  return {
    kind: "view",
    id,
    state: viewSettled(embed) ? "drawn" : "waiting",
    message: "",
    renderer,
  };
}

/**
 * Each widget on a mounted shell's first screen, in document order by kind.
 */
export function firstScreenReport(shell: Element): FirstScreenWidget[] {
  const widgets: FirstScreenWidget[] = [];
  for (const embed of shell.querySelectorAll(".wordgard-view-embed"))
    if (onScreen(embed)) widgets.push(viewWidget(embed as HTMLElement));
  shell.querySelectorAll(".wordgard-diagram").forEach((diagram, index) => {
    if (!onScreen(diagram)) return;
    const status = diagram.querySelector(":scope > p[role=status]")?.textContent ?? "";
    const drawn = !!diagram.querySelector(".wordgard-diagram-canvas > svg");
    widgets.push({
      kind: "diagram",
      id: String(index),
      state: drawn ? "drawn" : /unavailable/i.test(status) ? "failed" : "waiting",
      message: drawn ? "" : status.trim().slice(0, 200),
      renderer: "mermaid",
    });
  });
  shell.querySelectorAll(".wordgard-dataframe-table").forEach((table, index) => {
    if (!onScreen(table)) return;
    const status = table.querySelector(".wordgard-dataframe-body > p") as HTMLElement | null;
    const text = status && !status.hidden ? (status.textContent ?? "") : "";
    const drawn = !!table.querySelector(".wordgard-dataframe-canvas")?.querySelector(DATA_CELL);
    widgets.push({
      kind: "dataframe",
      id: String(index),
      state: drawn ? "drawn" : /unavailable|can't show/i.test(text) ? "failed" : "waiting",
      message: drawn ? "" : text.trim().slice(0, 200),
      renderer: "sift",
    });
  });
  shell.querySelectorAll("img").forEach((image, index) => {
    if (!onScreen(image)) return;
    const loaded = image.complete && image.naturalWidth > 0;
    widgets.push({
      kind: "image",
      id: image.getAttribute("alt") || String(index),
      state: loaded ? "drawn" : image.complete ? "failed" : "waiting",
      message: "",
      renderer: "image",
    });
  });
  return widgets;
}

/** The offscreen frame a caller mounts into; close it with closeCardFrame. */
export async function openCardFrame(signal: AbortSignal): Promise<HTMLIFrameElement> {
  await whenIdle();
  signal.throwIfAborted();
  return createFrame(globalThis.document, signal);
}

export function closeCardFrame(frame: HTMLIFrameElement) {
  unmountShell(frame);
  frame.remove();
}

/**
 * Render `doc`'s first screen in `frame` under `theme` and wait (bounded)
 * for its widgets. Returns the shell and its report.
 */
export async function mountFirstScreen(
  frame: HTMLIFrameElement,
  {
    doc,
    pageId,
    theme,
    signal,
    views = null,
    sources = null,
    snapshotRasterizer = null,
  }: {
    doc: A.Doc<import("../types/pages.d.ts").PageDoc>;
    pageId: string;
    theme: CardTheme;
    signal: AbortSignal;
    views?: Parameters<typeof readOnlyPageConfig>[0]["views"];
    sources?: Parameters<typeof readOnlyPageConfig>[0]["sources"];
    snapshotRasterizer?: SnapshotRasterizer | null;
  },
): Promise<{ shell: HTMLElement; report: FirstScreenWidget[] }> {
  const blocks = shellBlocks(doc);
  if (!blocks.length) throw Error("The Page has no first screen to draw");
  const shell = mountShell(frame, {
    blocks,
    pageId,
    theme,
    views,
    sources,
    snapshotRasterizer,
  });
  await widgetsReady(shell, signal);
  return { shell, report: firstScreenReport(shell) };
}

/**
 * Runs an executable view in its output frame and snapshots it. Only a
 * caller that may run the Page's view code passes it: the library backfill,
 * for Pages the account owns. Without it the view draws its title. The text
 * is its own chunk, fetched on the first snapshot.
 */
let frameRasterizerText: Promise<string> | undefined;
export const frameSnapshotRasterizer: SnapshotRasterizer = () =>
  (frameRasterizerText ??= import("../.output-dist/frame-rasterizer.mjs").then(
    (module) => module.FRAME_RASTERIZER,
  ));

/** A mounted shell drawn into one card-sized image. */
export async function rasterizeFirstScreen(
  frame: HTMLIFrameElement,
  shell: HTMLElement,
  signal: AbortSignal,
  theme: CardTheme,
): Promise<Blob> {
  const { domToCanvas } = await import("modern-screenshot");
  await whenIdle();
  signal.throwIfAborted();
  const start = performance.now();
  const backgroundColor = frame.contentWindow?.getComputedStyle(shell).backgroundColor;
  const canvas = await domToCanvas(shell, {
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    scale: CARD_SCALE,
    backgroundColor,
    font: false,
    timeout: 5_000,
    fetchFn: cardImageFetch(shell, globalThis.location.origin),
    filter: (node) => {
      if (node.nodeType !== 1) return true;
      const element = node as Element;
      return element.getBoundingClientRect().top < CARD_HEIGHT;
    },
  });
  const blob = await encodeCard(canvas);
  performance.measure?.("pages-card-capture", {
    start,
    end: performance.now(),
    detail: { theme, type: blob.type, bytes: blob.size },
  });
  signal.throwIfAborted();
  return blob;
}

/**
 * Both themes' images of `doc`'s first screen. `accept(report, theme)` runs
 * after each theme mounts; returning a string declines the draw with that
 * reason (CardDrawDeclined) before anything is rasterized.
 */
export async function renderCardImages({
  doc,
  pageId,
  signal,
  views = null,
  sources = null,
  themes = ["light", "dark"],
  accept = () => true,
  snapshotRasterizer = null,
}: {
  doc: A.Doc<import("../types/pages.d.ts").PageDoc>;
  pageId: string;
  signal: AbortSignal;
  views?: Parameters<typeof readOnlyPageConfig>[0]["views"];
  sources?: Parameters<typeof readOnlyPageConfig>[0]["sources"];
  themes?: readonly CardTheme[];
  accept?: (report: FirstScreenWidget[], theme: CardTheme) => true | string;
  snapshotRasterizer?: SnapshotRasterizer | null;
}): Promise<CardImage[]> {
  if (!shellBlocks(doc).length) throw Error("The Page has no first screen to draw");
  await import("modern-screenshot");
  const frame = await openCardFrame(signal);
  try {
    const images: CardImage[] = [];
    for (const theme of themes) {
      const { shell, report } = await mountFirstScreen(frame, {
        doc,
        pageId,
        theme,
        signal,
        views,
        sources,
        snapshotRasterizer,
      });
      const verdict = accept(report, theme);
      if (verdict !== true) throw new CardDrawDeclined(verdict, report);
      images.push({ theme, blob: await rasterizeFirstScreen(frame, shell, signal, theme), report });
    }
    return images;
  } finally {
    closeCardFrame(frame);
  }
}
