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
// image. `renderCardImages` composes them for both themes, for a caller that
// stores the picture: it stops before the raster when a widget is unfinished
// or a view failed (`unfinishedFirstScreen`), and when the caller's `accept`
// declines (card-backfill.ts). An executable view draws
// its title, unless the caller passes `snapshotRasterizer`: then it runs in
// its output frame and draws a snapshot. Only the backfill passes it.
//
// The rasterizer (modern-screenshot) loads with this module, which loads on
// the first capture, so neither grows the app's first download. Images are
// drawn at card size before they are inlined, and a cross-origin image is
// never drawn onto a canvas: it becomes a transparent pixel.
import * as A from "@automerge/automerge/slim";
import { Wordgard } from "wordgard/editor";
import {
  defer,
  filter,
  finalize,
  firstValueFrom,
  from,
  fromEvent,
  interval,
  race,
  take,
  timer,
} from "rxjs";
import { cardContent } from "../model/page-card.ts";
import { textPath } from "../model/richtext-format.ts";
import { decode } from "./wordgard-model.ts";
import { readOnlyPageConfig, type SnapshotRasterizer } from "./wordgard-page-config.ts";
import { componentWidgets, dataframeState, viewSettled, viewWidget } from "./widget-report.ts";
import { themeStore } from "./theme.ts";
import { CARD_HEIGHT, CARD_SCALE, CARD_WIDTH, encodeCard } from "./card-raster.ts";

export type ScreenBudget = { nodes: number; text: number };
export type ShellBlock = { id: string; spans: A.Span[] };
export type CardTheme = "light" | "dark";
/** One widget on the first screen after mounting. `state` reuses the view
 * states (`data-view-state`, `viewSettled`): `waiting` means it had not
 * settled at the deadline. An executable view reports `snapshot` when it
 * drew from its frame, or `caption` when it drew only its title. */
export type FirstScreenWidget = import("./widget-report.ts").MountedWidget;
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
.card-shell .wordgard-diagram-actions, .card-shell .pages-view-local-badge, .card-shell .pages-view-reset, .card-shell .pele-zoom,
.card-shell .wordgard-code-actions, .card-shell .wg-code-language { display: none !important; }
.card-shell .wordgard-diagram-canvas { padding-inline-end: 0 !important; overflow: hidden; }
.card-shell .wordgard-document .pages-table-scroll { overflow: hidden; }
.card-shell .wordgard-document .pages-table-scroll > table { min-width: 0; table-layout: auto; }
.card-shell .wordgard-document .pages-table-scroll > table > colgroup > col { width: auto !important; }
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
    stateDoc$ = null,
    snapshotRasterizer = null,
  }: {
    blocks: readonly ShellBlock[];
    pageId: string;
    theme: CardTheme;
    views: Parameters<typeof readOnlyPageConfig>[0]["views"];
    sources: Parameters<typeof readOnlyPageConfig>[0]["sources"];
    stateDoc$?: Parameters<typeof readOnlyPageConfig>[0]["stateDoc$"];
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
          stateDoc$,
          snapshotRasterizer,
        }),
        Wordgard.editorAttributes.of({ class: "wordgard-document" }),
      ],
    });
  }
  return shell;
}

const onScreen = (element: Element) => element.getBoundingClientRect().top < CARD_HEIGHT;

export { viewSettled };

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
  for (const table of shell.querySelectorAll(".wordgard-dataframe-table"))
    if (onScreen(table) && dataframeState(table).state === "waiting") return false;
  for (const { element, state } of componentWidgets(shell))
    if (onScreen(element) && state === "waiting") return false;
  return true;
}

/**
 * Wait (bounded) for the first screen's widgets and images. A widget still
 * drawing at the deadline is reported `waiting`; a caller that rasterizes
 * anyway (previewScreen) draws it as it is.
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
function cardImageFetch(
  shell: Element,
  origin: string,
  scale: number,
): (url: string) => Promise<string | false> {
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
    canvas.width = Math.max(1, Math.min(img.naturalWidth, Math.round(rect.width * scale)));
    canvas.height = Math.max(1, Math.min(img.naturalHeight, Math.round(rect.height * scale)));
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
    widgets.push({
      kind: "dataframe",
      id: String(index),
      ...dataframeState(table),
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
  for (const { element, ...component } of componentWidgets(shell))
    if (onScreen(element)) widgets.push({ kind: "component", ...component, renderer: "component" });
  return widgets;
}

/**
 * Why `report`'s first screen isn't stored as the Page's card picture, or
 * null when it may be: `waiting` while a widget hasn't finished, `failed`
 * when a view or a table didn't draw.
 *
 * A stored picture stands until the first screen's `card_hash` changes, and
 * a view's document is not part of that hash. So a picture is stored only
 * when it shows the first screen whole. A view that failed here (its chart
 * threw, its renderer or data didn't load, or the tab may not read it) may
 * draw in another tab or on a later visit, and nothing would replace a
 * picture of its error. A table is the same: its data is fetched, and a
 * source-bound table reads its version from the sources document, so a
 * failed fetch or a sources document that hasn't arrived shows an error
 * another tab wouldn't. A trusted component reads a source the same way. A
 * table with no rows has drawn. A diagram that
 * gave up is drawn as the Page shows it: its source is in the Page
 * document, so it fails the same way everywhere. An image that failed is drawn as
 * its empty slot. That is a repeatable failure for a missing asset, and
 * best effort for an https image that was unreachable at capture time.
 */
export function unfinishedFirstScreen(
  report: readonly FirstScreenWidget[],
): "waiting" | "failed" | null {
  if (report.some((widget) => widget.state === "waiting")) return "waiting";
  const undrawn = (widget: FirstScreenWidget) =>
    (widget.kind === "view" || widget.kind === "dataframe" || widget.kind === "component") &&
    (widget.state === "failed" || widget.state === "blocked");
  return report.some(undrawn) ? "failed" : null;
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
    stateDoc$ = null,
    snapshotRasterizer = null,
  }: {
    doc: A.Doc<import("../types/pages.d.ts").PageDoc>;
    pageId: string;
    theme: CardTheme;
    signal: AbortSignal;
    views?: Parameters<typeof readOnlyPageConfig>[0]["views"];
    sources?: Parameters<typeof readOnlyPageConfig>[0]["sources"];
    stateDoc$?: Parameters<typeof readOnlyPageConfig>[0]["stateDoc$"];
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
    stateDoc$,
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
export { frameSnapshotRasterizer } from "./frame-runtime.ts";

/** A mounted shell drawn into one card-sized image. */
export async function rasterizeFirstScreen(
  frame: HTMLIFrameElement,
  shell: HTMLElement,
  signal: AbortSignal,
  theme: CardTheme,
  scale = CARD_SCALE,
): Promise<Blob> {
  const { domToCanvas } = await import("modern-screenshot");
  await whenIdle();
  signal.throwIfAborted();
  const start = performance.now();
  const backgroundColor = frame.contentWindow?.getComputedStyle(shell).backgroundColor;
  const canvas = await domToCanvas(shell, {
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    scale,
    backgroundColor,
    font: false,
    timeout: 5_000,
    fetchFn: cardImageFetch(shell, globalThis.location.origin, scale),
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
 * Both themes' images of `doc`'s first screen, for storing. After each
 * theme mounts, an unfinished first screen (`unfinishedFirstScreen`)
 * declines the draw with its reason (CardDrawDeclined) before anything is
 * rasterized; otherwise `accept(report, theme)` runs, and returning a string
 * declines it with that reason.
 */
export async function renderCardImages({
  doc,
  pageId,
  signal,
  views = null,
  sources = null,
  stateDoc$ = null,
  themes = ["light", "dark"],
  accept = () => true,
  snapshotRasterizer = null,
}: {
  doc: A.Doc<import("../types/pages.d.ts").PageDoc>;
  pageId: string;
  signal: AbortSignal;
  views?: Parameters<typeof readOnlyPageConfig>[0]["views"];
  sources?: Parameters<typeof readOnlyPageConfig>[0]["sources"];
  stateDoc$?: Parameters<typeof readOnlyPageConfig>[0]["stateDoc$"];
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
        stateDoc$,
        snapshotRasterizer,
      });
      const verdict = unfinishedFirstScreen(report) ?? accept(report, theme);
      if (verdict !== true) throw new CardDrawDeclined(verdict, report);
      images.push({ theme, blob: await rasterizeFirstScreen(frame, shell, signal, theme), report });
    }
    return images;
  } finally {
    closeCardFrame(frame);
  }
}

// An explicit, local cover choice. The isolated read-only shell omits editor
// controls, selections and comments. Never run executable figures for this.
export async function previewScreen(
  session: import("./session.ts").PageSession,
  signal: AbortSignal,
) {
  const { doc, pageId, views, pageSources, viewState } = session;
  if (!doc || doc.page_id !== pageId) throw Error("Open the Page to capture its first screen.");
  const stateDoc$ = viewState
    ? defer(() => viewState.doc$.pipe(finalize(viewState.demand())))
    : null;
  const theme = themeStore.getSnapshot().resolved;
  const frame = await openCardFrame(signal);
  try {
    const { shell } = await mountFirstScreen(frame, {
      doc,
      pageId,
      signal,
      theme,
      views,
      sources: pageSources,
      stateDoc$,
    });
    return await rasterizeFirstScreen(frame, shell, signal, theme, 2);
  } finally {
    closeCardFrame(frame);
  }
}
