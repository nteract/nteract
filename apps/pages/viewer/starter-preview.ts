// The "Get started" preview (GetStarted.tsx): a starter's content drawn by the
// read-only Page renderer, in the column an open Page uses, with an agent's
// caret after its title. No Page exists yet, so nothing here reads a session;
// the dataset and pictures come from the Worker's starter asset route. This
// module is part of the editor chunk (page-editor.ts) and holds no starter
// content: the screen passes the parts in.
import type * as A from "@automerge/automerge/slim";
import { BehaviorSubject, of } from "rxjs";
import { Wordgard } from "wordgard/editor";
import { imageSpans, markdownSpans, nodeSpans } from "../model/richtext-page.ts";
import type { SourcesDoc } from "../types/pages.d.ts";
import {
  STARTER_ASSETS,
  STARTER_ASSET_PATH,
  VEGA_LITE_MEDIA_TYPE,
  partsSources,
  partsViews,
} from "../shared/starter-parts.ts";
import type { StarterAssetName, StarterData, StarterPart } from "../shared/starter-parts.ts";
import { PageSourceStore } from "./page-source-store.ts";
import { presenceColor } from "./presence-color.ts";
import { decode } from "./wordgard-model.ts";
import { readOnlyPageConfig } from "./wordgard-page-config.ts";
import type { ViewReplicasLike } from "./wordgard-views.ts";

/** The Page id the preview's asset addresses carry. No Page has it. */
export const PREVIEW_PAGE_ID = "00000000-0000-4000-8000-000000000000";

const ASSET_NAMES = Object.keys(STARTER_ASSETS) as StarterAssetName[];
/** The asset id the preview's source records name for a starter asset: its
 * index, padded to an id's 64 hex digits. Only `previewRequest` reads it. */
const previewAssetId = (name: StarterAssetName) =>
  (ASSET_NAMES.indexOf(name) + 1).toString(16).padStart(64, "0");

/**
 * Fetch for the preview's source store: a request for one of the preview's
 * asset ids reads the starter asset behind it.
 */
export function previewRequest(request: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const name = ASSET_NAMES.find((candidate) => url.includes(previewAssetId(candidate)));
    return name ? request(STARTER_ASSET_PATH + name, init) : new Response(null, { status: 404 });
  };
}

const WRITER = Object.freeze({ principal: "starter", displayName: "Starter", driver: "Browser" });
const SET_AT = "2026-01-01T00:00:00.000Z";

/** A sources document holding these parts' sources, as the host stores one. */
export function previewSourcesDoc(data: StarterData, parts: readonly StarterPart[]): SourcesDoc {
  const sources: Record<string, unknown> = {};
  for (const source of partsSources(data, parts)) {
    const state = {
      asset_id: previewAssetId(source.asset),
      media_type: STARTER_ASSETS[source.asset],
    };
    sources[source.source_id] = {
      name: source.name,
      revision: "1",
      current: state,
      producer: { kind: "upload", at: SET_AT, by: WRITER },
      history: [{ revision: "1", name: source.name, ...state, at: SET_AT, by: WRITER }],
    };
  }
  return { sources } as unknown as SourcesDoc;
}

/** The view replicas the renderer asks for a placed view: always ready. */
export function previewViews(data: StarterData, parts: readonly StarterPart[]): ViewReplicasLike {
  const views = new Map(partsViews(data, parts).map((view) => [view.view_id, view]));
  return {
    hold(viewId) {
      const view = views.get(viewId);
      return {
        view$: of(
          view
            ? {
                status: "ready" as const,
                view: {
                  view_id: view.view_id,
                  title: view.title,
                  media_type: VEGA_LITE_MEDIA_TYPE,
                  spec: view.spec,
                  ...(view.data && { data: view.data }),
                  revision: "1",
                  specText: JSON.stringify(view.spec),
                },
              }
            : {
                status: "unavailable" as const,
                reason: "missing" as const,
                sentence: "This view is unavailable.",
              },
        ),
        release() {},
      };
    },
  };
}

/** One part's content as the spans a Page block stores. A table carries its
 * source's media type, which the host reads from the source on a real edit. */
export function partSpans(part: StarterPart, data: StarterData): A.Span[] {
  if (part.kind === "markdown") return markdownSpans(part.markdown);
  if (part.kind === "view") return nodeSpans({ type: "view", attrs: { view_id: part.view_id } });
  if (part.kind === "dataframe") {
    const source = data.sources?.find((entry) => entry.source_id === part.source_id);
    if (!source) throw new Error(`No starter source ${part.source_id}`);
    return nodeSpans({
      type: "dataframe",
      attrs: {
        binding: { source_id: part.source_id },
        media_type: STARTER_ASSETS[source.asset],
        title: part.title,
      },
    });
  }
  return imageSpans({ src: STARTER_ASSET_PATH + part.asset, alt: part.alt });
}

/** The caret's flag, and the account whose agent it stands for. */
export type PreviewAgent = { flag: string; principal: string | null };
export type StarterPreviewInput = {
  title: string;
  parts: readonly StarterPart[];
  /** The sources and views the parts name. */
  data: StarterData;
  agent: PreviewAgent;
  request?: typeof fetch;
};

/** Put the caret at the end of the title's text, where a peer's caret sits in
 * an open Page (WordgardEditor.tsx `.wordgard-caret-layer`). */
function placeCaret(article: HTMLElement, title: HTMLElement, caret: HTMLElement) {
  // The last character's box: a collapsed range at the end of an element has
  // no box of its own.
  const text = title.firstChild;
  if (!text || !text.textContent) return;
  const range = title.ownerDocument.createRange();
  range.setStart(text, text.textContent.length - 1);
  range.setEnd(text, text.textContent.length);
  const rects = range.getClientRects();
  const at = rects[rects.length - 1];
  if (!at) return;
  const frame = article.getBoundingClientRect();
  const left = at.right - frame.left + 3;
  caret.style.left = `${left}px`;
  caret.style.top = `${at.top - frame.top}px`;
  caret.style.height = `${at.height}px`;
  // The flag opens to the left when it would cross the column's right edge.
  caret.dataset.labelSide = left > frame.width - 140 ? "left" : "right";
}

function paintCaret(caret: HTMLElement, agent: PreviewAgent) {
  // The colour an agent of this account gets in an open Page.
  const color = presenceColor(agent.principal, "agent");
  caret.style.setProperty("--peer-color", color.background);
  caret.style.setProperty("--peer-foreground", color.foreground);
  const flag = caret.firstElementChild;
  if (flag) flag.textContent = agent.flag;
}

/**
 * Draw a starter into `host` as an open Page lays one out (render-page.ts
 * `drawPage`): its title, then one read-only block per part. `paint(agent)`
 * changes the caret's flag and colours; `close()` removes the drawing and
 * ends its source store.
 */
export function drawStarterPreview(
  host: HTMLElement,
  { title, parts, data, agent, request }: StarterPreviewInput,
): { paint(agent: PreviewAgent): void; close(): void } {
  const document = host.ownerDocument;
  const sources = new PageSourceStore({
    pageId: PREVIEW_PAGE_ID,
    doc$: new BehaviorSubject<SourcesDoc | undefined>(previewSourcesDoc(data, parts)),
    request: previewRequest(request),
  });
  const views = previewViews(data, parts);
  let resize: ResizeObserver | undefined;
  try {
    const page = document.createElement("div");
    page.className = "workspace document render-page get-started-page";
    const article = page.appendChild(document.createElement("article"));
    const heading = article.appendChild(document.createElement("h3"));
    heading.className = "document-title";
    heading.textContent = title;
    for (const part of parts) {
      const section = article.appendChild(document.createElement("section"));
      section.className = "page-block";
      const wrap = section.appendChild(document.createElement("div"));
      wrap.className = "rich-editor wordgard-editor";
      Wordgard.create({
        parent: wrap,
        doc: decode(partSpans(part, data)).doc,
        config: [
          readOnlyPageConfig({ pageId: PREVIEW_PAGE_ID, views, sources, card: false }),
          Wordgard.editorAttributes.of({ class: "wordgard-document" }),
        ],
      });
    }
    const layer = article.appendChild(document.createElement("div"));
    layer.className = "wordgard-caret-layer";
    layer.setAttribute("aria-hidden", "true");
    const caret = layer.appendChild(document.createElement("span"));
    caret.className = "peer-caret";
    caret.appendChild(document.createElement("span"));
    paintCaret(caret, agent);
    host.replaceChildren(page);
    const place = () => placeCaret(article, heading, caret);
    place();
    if (typeof ResizeObserver === "function") {
      resize = new ResizeObserver(place);
      resize.observe(article);
    }
    return {
      paint: (next) => paintCaret(caret, next),
      close() {
        resize?.disconnect();
        // Removing Wordgard's elements disconnects their widgets.
        host.replaceChildren();
        sources.destroy();
      },
    };
  } catch (error) {
    resize?.disconnect();
    host.replaceChildren();
    sources.destroy();
    throw error;
  }
}
