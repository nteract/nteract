// The render page at `/render/<page_id>` (docs/adr/pages-render-links.md,
// Decisions 2 and 4): a whole Page drawn read-only for a browser that is not
// signed in, with live views, no editor chrome, and a JSON report of what
// drew. main.tsx takes the route and the link's token (render-route.ts) and
// never mounts the app here; this module loads with the editor chunk
// (page-editor.ts) and its stylesheet. render-route.ts `bootRenderPage`
// waits for that load and ends the page when it fails or outlasts the load
// deadline.
//
// The lifecycle is render-machine.ts. Its effects run here:
//
// - arm, disarm: the load deadline, from `start` until the draw. `loadMs`
//   is what this code's load left of it.
// - exchange: `POST /render/<page_id>/session` spends the link for the
//   render cookie. A used link (409 `render_link_used`) goes on with the
//   session the browser holds; with no token the page goes on the same way.
// - connect: `GET /render/<page_id>/connect`, checked here: it names this
//   Page, a document and the host, and grants no write.
// - read: the Page reader's socket half (page-reader.ts `connectPageReader`)
//   over `/render/<page_id>/sync`, until the Page and its sources document
//   have answered (hydrating shared view state from the connect snapshot and
//   live `t: "state"` frames). No Page session, nothing in browser storage.
// - draw: every block, read-only (wordgard-page-config.ts with `card:
//   false`), views live in their frames, views, dataframes and images at
//   once, every asset through render-assets.ts. `?view=<view_id>` draws that
//   view alone, whether or not a block on the Page names it. A view the
//   connect answer doesn't list ends the page `view_not_found` before the
//   reader opens.
// - watch: the widgets (widget-report.ts), and KaTeX when the draw holds
//   math, until each has drawn or given up, or RENDER_DEADLINE_MS.
// - finish: the report in `script#pages-render-report`, then
//   `data-render-state` on the root element. A settled page closes the
//   reader's socket and keeps its replicas, so every widget keeps what it
//   drew; a failed page closes the reader and aborts its requests. A throw
//   here still ends the page failed, with a report.
//
// The page requests its render routes, the build's own files, the library
// catalog (on the deployment's library origin when it names one) and the
// output frame's host. It never requests `/api/`, `/p/` or `/mcp`, and
// writes nothing to browser storage. `?theme=` or the system preference
// decides the theme. The shell's head script and theme store may read the
// stored preference before this module runs; it never decides the theme
// here and is never written.
import * as A from "@automerge/automerge/slim";
import { Wordgard } from "wordgard/editor";
import type { Subscription } from "rxjs";
import { orderedBlockIds } from "../model/order.ts";
import { textPath } from "../model/richtext-format.ts";
import { noteBody, referencedFootnotes } from "../model/footnotes.ts";
import { isTextColor, textColorAttributes } from "../model/marks.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { VIEW_BLOCK, validViewId } from "../shared/views.ts";
import {
  RENDER_REPORT_ID,
  reportWithinLimits,
  type RenderError,
  type RenderReport,
} from "../shared/render-report.ts";
import { decode } from "./wordgard-model.ts";
import { readOnlyPageConfig } from "./wordgard-page-config.ts";
import { PageReaderRefused, connectPageReader } from "./page-reader.ts";
import { pageSyncAddress } from "./page-connection.ts";
import { renderAssets } from "./render-assets.ts";
import { renderTheme } from "./render-route.ts";
import { applyTheme } from "./theme.ts";
import { renderWidgets, widgetsSettled } from "./widget-report.ts";
import { preloadKatex } from "./wordgard-math.ts";
import {
  RENDER_INITIAL,
  loadDeadline,
  renderStateAttribute,
  renderTransition,
  settleWatch,
  type RenderEvent,
  type RenderState,
} from "./render-machine.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type PageReader = import("./page-reader.ts").PageReader;
export type PageReaderAnswer = import("./page-reader.ts").PageReaderAnswer;
/** What the page says when the browser holds no live render session. */
export const ASK_FOR_A_NEW_LINK =
  "This render link has expired or was already opened. Ask the agent for a new link.";
const SESSION_CODES = new Set([
  "render_link_invalid",
  "render_link_used",
  "render_session_invalid",
]);
const SHOWN: Record<string, string> = {
  render_link_limit:
    "Too many render links are open for this Page. Ask the agent for a new link in a few minutes.",
  render_unavailable: "Render links are off on this deployment.",
  view_not_found: "No view with this id is saved on this Page.",
};

/** The sentence the page shows for a failure with `code`. */
export const failureSentence = (code: string): string =>
  SESSION_CODES.has(code)
    ? ASK_FOR_A_NEW_LINK
    : (SHOWN[code] ?? "This Page couldn't be drawn. Ask the agent for a new link.");

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const refused = (code: string, message: string): RenderEvent => ({
  type: "refused",
  error: { code, message },
});

/** A render route's refusal: the server's code and message when it sent
 * them, otherwise the status. */
async function refusalOf(response: Response): Promise<RenderEvent> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A refusal from something other than the render route has no JSON.
  }
  const fields = plainObject(body) ? body : {};
  return refused(
    typeof fields.code === "string" ? fields.code : `http_${response.status}`,
    typeof fields.error === "string"
      ? fields.error
      : `The render route answered ${response.status}.`,
  );
}

const unreachable = (error: unknown) =>
  refused("render_network", `The render route didn't answer: ${String(error)}`);

/**
 * Spend `token` for the render session: `exchanged`, or the route's refusal.
 */
export async function exchangeLink(
  fetcher: typeof fetch,
  pageId: string,
  token: string,
  signal?: AbortSignal,
): Promise<RenderEvent> {
  try {
    const response = await fetcher(`/render/${encodeURIComponent(pageId)}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
      credentials: "same-origin",
      ...(signal && { signal }),
    });
    return response.ok ? { type: "exchanged" } : await refusalOf(response);
  } catch (error) {
    return unreachable(error);
  }
}

/**
 * Read the render connect answer with the session the browser holds. It
 * must name `pageId`, the document and the host, and grant no write.
 */
export async function connectRender(
  fetcher: typeof fetch,
  pageId: string,
  signal?: AbortSignal,
): Promise<{ answer: PageReaderAnswer } | RenderEvent> {
  let response: Response;
  try {
    response = await fetcher(`/render/${encodeURIComponent(pageId)}/connect`, {
      credentials: "same-origin",
      ...(signal && { signal }),
    });
  } catch (error) {
    return unreachable(error);
  }
  if (!response.ok) return refusalOf(response);
  const answer: unknown = await response.json().catch(() => null);
  if (
    !plainObject(answer) ||
    answer.page_id !== pageId ||
    typeof answer.documentId !== "string" ||
    typeof answer.serverSenderId !== "string" ||
    answer.canWrite !== false
  )
    return refused("render_connect_invalid", "The render connect answer isn't this Page's.");
  const rawViewState = answer.view_state;
  const view_state =
    plainObject(rawViewState) &&
    typeof rawViewState.seq === "number" &&
    plainObject(rawViewState.values)
      ? {
          seq: rawViewState.seq,
          values: Object.fromEntries(
            Object.entries(rawViewState.values).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
        }
      : undefined;
  return {
    answer: {
      documentId: answer.documentId,
      serverSenderId: answer.serverSenderId,
      documents: answer.documents,
      ...(view_state && { view_state }),
    },
  };
}

/**
 * Whether the connect answer's `documents` lists view `viewId`: a
 * well-formed view id (shared/views.ts `validViewId`) mapped to a non-empty
 * document id. The host lists every saved view whose document it serves,
 * placed on the Page or not (worker/index.ts `viewDocumentIds`): the same
 * set a link can be issued for.
 */
export function savedView(documents: unknown, viewId: string): boolean {
  if (!validViewId(viewId)) return false;
  const views = plainObject(documents) ? documents.views : undefined;
  if (!plainObject(views) || !Object.hasOwn(views, viewId)) return false;
  const documentId = views[viewId];
  return typeof documentId === "string" && documentId !== "";
}

/**
 * The spans that draw `viewId` alone: the first block on the Page that names
 * it, with that block's attributes, or a view block that carries only
 * `view_id` when none does.
 */
function viewSpans(doc: A.Doc<PageDoc>, viewId: string): A.Span[] {
  for (const id of orderedBlockIds(doc))
    for (const span of A.spans(doc, textPath(id))) {
      if (span.type !== "block" || String(span.value.type) !== VIEW_BLOCK) continue;
      const attrs = span.value.attrs as { view_id?: unknown } | undefined;
      // Stored attributes may be Automerge ImmutableStrings.
      if (String(attrs?.view_id ?? "") === viewId)
        return [{ ...span, value: { ...span.value, parents: [] } }];
    }
  return [
    {
      type: "block",
      value: { type: VIEW_BLOCK, parents: [], attrs: { view_id: viewId }, isEmbed: false },
    },
  ];
}

/** A footnote's text, with its inline marks; a link draws as text. */
function footnoteBody(document: Document, doc: A.Doc<PageDoc>, id: string): Node[] {
  const body = noteBody(doc, id);
  if (!body) return [document.createTextNode("Footnote unavailable.")];
  const nodes: Node[] = [];
  for (const span of A.spans(body, ["richText"])) {
    if (span.type !== "text") continue;
    const marks = span.marks ?? {};
    let node: Node = document.createTextNode(String(span.value));
    if (isTextColor(marks.color)) {
      const span = document.createElement("span");
      for (const [key, value] of Object.entries(textColorAttributes(marks.color)))
        span.setAttribute(key, value);
      span.append(node);
      node = span;
    }
    for (const [mark, tag] of [
      ["code", "code"],
      ["strong", "strong"],
      ["em", "em"],
      ["strike", "s"],
      ["highlight", "mark"],
    ] as const)
      if (marks[mark]) {
        const wrap = document.createElement(tag);
        wrap.append(node);
        node = wrap;
      }
    nodes.push(node);
  }
  return nodes;
}

/**
 * The Page's footnotes below its blocks, numbered as the open Page numbers
 * their markers (PageFootnotes.tsx), which shows each only in a popup.
 */
function drawFootnotes(document: Document, article: HTMLElement, doc: A.Doc<PageDoc>) {
  const ids = referencedFootnotes(doc);
  if (!ids.length) return;
  const style = article.appendChild(document.createElement("style"));
  style.textContent = ids
    .map((id, i) => `wg-content sup[data-footnote-id="${id}"]::after { content: "${i + 1}" }`)
    .join("\n");
  const section = article.appendChild(document.createElement("section"));
  section.className = "render-footnotes";
  section.setAttribute("aria-label", "Footnotes");
  const list = section.appendChild(document.createElement("ol"));
  for (const id of ids) {
    const item = list.appendChild(document.createElement("li"));
    item.dataset.footnoteId = id;
    item.append(...footnoteBody(document, doc, id));
  }
}

/**
 * Draw `doc` into `mount` as an open Page lays it out (main.tsx: `main.workspace.document >
 * article`), read-only: its title, every block and its footnotes, or the
 * view `viewId` alone. Returns the drawn `main`.
 */
function drawPage(
  document: Document,
  mount: HTMLElement,
  doc: A.Doc<PageDoc>,
  {
    viewId,
    config,
  }: { viewId: string | null; config: () => ReturnType<typeof readOnlyPageConfig> },
): HTMLElement {
  const blocks: { id: string; spans: A.Span[] }[] = [];
  if (viewId) blocks.push({ id: viewId, spans: viewSpans(doc, viewId) });
  else
    for (const id of orderedBlockIds(doc)) blocks.push({ id, spans: A.spans(doc, textPath(id)) });
  const main = document.createElement("main");
  main.className = viewId
    ? "workspace document render-page render-view"
    : "workspace document render-page";
  const article = main.appendChild(document.createElement("article"));
  if (!viewId) {
    const title = article.appendChild(document.createElement("h1"));
    title.className = "document-title";
    title.textContent = doc.title || "Untitled";
  }
  for (const block of blocks) {
    const section = article.appendChild(document.createElement("section"));
    section.className = "page-block";
    section.dataset.blockId = block.id;
    const wrap = section.appendChild(document.createElement("div"));
    wrap.className = "rich-editor wordgard-editor";
    Wordgard.create({
      parent: wrap,
      doc: decode(block.spans).doc,
      config: [config(), Wordgard.editorAttributes.of({ class: "wordgard-document" })],
    });
  }
  if (!viewId) drawFootnotes(document, article, doc);
  mount.replaceChildren(main);
  return main;
}

function drawFailure(document: Document, mount: HTMLElement, error: RenderError) {
  const main = document.createElement("main");
  main.className = "workspace document render-page";
  const article = main.appendChild(document.createElement("article"));
  const sentence = article.appendChild(document.createElement("p"));
  sentence.className = "render-failure";
  sentence.setAttribute("role", "alert");
  sentence.textContent = failureSentence(error.code);
  mount.replaceChildren(main);
}

/** Write `report`, cut to the reader's limits, and return what was written.
 * Exported for the reader's property tests (shared/render-report-property.test.mjs). */
export function writeReport(document: Document, report: RenderReport): RenderReport {
  const written = reportWithinLimits(report);
  document.getElementById(RENDER_REPORT_ID)?.remove();
  const script = document.createElement("script");
  // The reader (shared/render-report.ts renderReportIn) takes the last start
  // tag carrying exactly `type="application/json"` and the report id, so the
  // report goes after everything a Page's content draws.
  script.type = "application/json";
  script.id = RENDER_REPORT_ID;
  // The report is data. `<` is escaped so no text in it can close the element.
  script.textContent = JSON.stringify(written).replace(/</g, "\\u003c");
  document.body.append(script);
  return written;
}

const documentSize = (document: Document) => {
  const scroller = document.scrollingElement ?? document.documentElement;
  return { width: scroller.scrollWidth, height: scroller.scrollHeight };
};

/** One animation frame, so the last layout lands before heights are read;
 * bounded for a page that draws no frames. */
const nextFrame = (window: Window | null) =>
  new Promise<void>((resolve) => {
    const done = () => resolve();
    window?.requestAnimationFrame?.(done);
    setTimeout(done, 100);
  });

/** Run one cleanup step; a step that throws leaves the ones after it to run. */
const attempt = (step: () => void) => {
  try {
    step();
  } catch {
    // The page's failed report already names the first failure.
  }
};

/**
 * Run the render page for `pageId` under `mount` (`#root`). Resolves with
 * the report once the page has settled or failed.
 */
export function renderPage({
  pageId,
  token,
  document = globalThis.document,
  mount = document.getElementById("root") ?? document.body,
  search = globalThis.location?.search ?? "",
  href = globalThis.location?.href ?? "http://localhost/",
  fetcher = (input, init) => globalThis.fetch(input, init),
  matchMedia = globalThis.matchMedia?.bind(globalThis) ?? null,
  openReader = connectPageReader,
  loadMath = preloadKatex,
  scheduler,
  deadlineMs,
  loadMs,
}: {
  pageId: string;
  token: string | null;
  document?: Document;
  mount?: HTMLElement;
  search?: string;
  href?: string;
  fetcher?: typeof fetch;
  matchMedia?: ((query: string) => { matches: boolean }) | null;
  openReader?: typeof connectPageReader;
  loadMath?: () => Promise<void>;
  scheduler?: import("rxjs").SchedulerLike;
  deadlineMs?: number;
  loadMs?: number;
}): Promise<RenderReport> {
  const params = new URLSearchParams(search);
  const viewId = params.get("view") || null;
  const theme = renderTheme(params.get("theme"), matchMedia);
  const root = document.documentElement;
  // The root class, data-theme and color-scheme, which the stylesheet and
  // Vega follow. applyTheme only writes to the root.
  applyTheme({ mode: theme }, { document });
  root.dataset.renderState = "loading";
  // Images' dark variants and executable views follow this fixed theme,
  // never the tab's stored preference (theme.ts `themeStore`).
  const fixedTheme = {
    getSnapshot: () => ({ mode: theme, resolved: theme }),
    subscribe: () => () => {},
  };
  const assets = renderAssets(pageId, { origin: new URL(href).origin, fetcher });
  const controller = new AbortController();
  let answer: PageReaderAnswer | null = null;
  let reader: PageReader | null = null;
  let drawn: HTMLElement | null = null;
  let watching: Subscription | null = null;
  let loading: Subscription | null = null;
  // KaTeX loads on first use (`loadMath`): a draw that holds math waits for
  // it, and math draws as TeX until then (wordgard-math.ts
  // renderMathPreview). A load that fails ends the wait too, and the math
  // stays TeX.
  let mathReady = true;
  let finished = false;
  let state: RenderState = RENDER_INITIAL;

  return new Promise((resolve) => {
    const dispatch = (event: RenderEvent) => {
      const next = renderTransition(state, event);
      state = next.state;
      for (const effect of next.effects) run(effect.type);
    };
    const fail = (code: string) => (error: unknown) =>
      dispatch(refused(code, error instanceof Error ? error.message : String(error)));

    const draw = () => {
      if (!reader) throw Error("The reader isn't open");
      const doc = reader.doc;
      const { views, sources, sourcesAnswer$, stateDoc$ } = reader;
      document.title = doc.title || "Untitled";
      drawn = drawPage(document, mount, doc, {
        viewId,
        config: () =>
          readOnlyPageConfig({
            pageId,
            eagerDataframes: true,
            views,
            sources,
            card: false,
            eager: true,
            assets,
            theme: fixedTheme,
            sourcesAnswer$,
            stateDoc$,
          }),
      });
      if (drawn?.querySelector(".pages-equation-rendered")) {
        mathReady = false;
        const loaded = () => (mathReady = true);
        void loadMath().then(loaded, loaded);
      }
      dispatch({ type: "drawn" });
    };

    /** The report for the final state, measured while the page stands as
     * drawn. The reader's socket, or the whole reader, goes next; the report
     * and the root's state are written last, so nothing still looks a
     * document up once the page reads as finished. */
    const conclude = async () => {
      const final = state as Extract<RenderState, { name: "settled" | "failed" }>;
      if (final.name === "settled") {
        await nextFrame(document.defaultView);
        await nextFrame(document.defaultView);
      }
      const error = final.name === "failed" ? final.error : null;
      if (error) drawFailure(document, mount, error);
      const report: RenderReport = {
        version: 1,
        state: final.name,
        page_id: pageId,
        view_id: viewId,
        theme,
        error,
        widgets: final.name === "settled" && drawn ? renderWidgets(drawn) : [],
        document: documentSize(document),
      };
      // What is drawn stays drawn: a live view reads its replica and the
      // source store for as long as it shows, so a settled page closes only
      // the socket.
      if (final.name === "settled") reader?.disconnect();
      else {
        reader?.close();
        controller.abort();
      }
      const written = writeReport(document, report);
      root.dataset.renderState = renderStateAttribute(final);
      return written;
    };

    const finish = async () => {
      if (finished) return;
      finished = true;
      watching?.unsubscribe();
      loading?.unsubscribe();
      watching = loading = null;
      let report: RenderReport;
      try {
        report = await conclude();
      } catch (cause) {
        // The page still ends failed, with a report and a sentence: each
        // step of the cleanup runs whether or not the one before it threw.
        const error = {
          code: "render_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        };
        report = {
          version: 1,
          state: "failed",
          page_id: pageId,
          view_id: viewId,
          theme,
          error,
          widgets: [],
          document: documentSize(document),
        };
        const failed = report;
        attempt(() => reader?.close());
        attempt(() => controller.abort());
        attempt(() => drawFailure(document, mount, error));
        attempt(() => (report = writeReport(document, failed)));
        root.dataset.renderState = "failed";
      }
      resolve(report);
    };

    const run = (effect: import("./render-machine.ts").RenderEffect["type"]) => {
      switch (effect) {
        case "arm":
          loading = loadDeadline({ scheduler, loadMs }).subscribe(dispatch);
          return;
        case "disarm":
          loading?.unsubscribe();
          loading = null;
          return;
        case "exchange":
          void exchangeLink(fetcher, pageId, token ?? "", controller.signal).then(dispatch);
          return;
        case "connect":
          void connectRender(fetcher, pageId, controller.signal).then((outcome) => {
            if (!("answer" in outcome)) dispatch(outcome);
            else if (viewId && !savedView(outcome.answer.documents, viewId))
              dispatch(refused("view_not_found", `No view ${viewId} is saved on this Page.`));
            else {
              answer = outcome.answer;
              dispatch({ type: "connected" });
            }
          }, fail("render_failed"));
          return;
        case "read":
          void openReader({
            pageId,
            answer: answer!,
            address: () =>
              pageSyncAddress(
                pageId,
                href,
                null,
                BUILD_FEATURES,
                `/render/${encodeURIComponent(pageId)}/sync`,
              ),
            request: assets.request,
            awaitSources: true,
            awaitState: true,
            signal: controller.signal,
          }).then(
            (opened) => {
              reader = opened;
              dispatch({ type: "read" });
            },
            (error) =>
              error instanceof PageReaderRefused
                ? dispatch(refused(`reader_${error.reason}`, error.message))
                : fail("render_failed")(error),
          );
          return;
        case "draw":
          try {
            draw();
          } catch (error) {
            fail("render_draw_failed")(error);
          }
          return;
        case "watch": {
          // Give ready 0px frames a bounded grace window so async React / data
          // views can finish painting and clear `data-output-empty` before
          // `conclude()` classifies still-empty views as failed.
          const emptyGraceMs = deadlineMs === undefined ? 2_000 : Math.min(2_000, deadlineMs);
          let emptySince: number | null = null;
          const clock = () => (scheduler ? scheduler.now() : Date.now());
          watching = settleWatch(
            () => {
              if (!mathReady || !drawn) return false;
              if (widgetsSettled(renderWidgets(drawn, { emptyAsFailed: false }))) return true;
              if (widgetsSettled(renderWidgets(drawn, { emptyAsFailed: true }))) {
                emptySince ??= clock();
                return clock() - emptySince >= emptyGraceMs;
              }
              emptySince = null;
              return false;
            },
            {
              scheduler,
              deadlineMs,
            },
          ).subscribe(dispatch);
          return;
        }
        case "finish":
          void finish();
          return;
      }
    };
    dispatch({ type: "start", token: !!token });
  });
}
