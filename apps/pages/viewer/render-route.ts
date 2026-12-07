// The render page's address, `/render/<page_id>[?view=…&theme=…]#t=<token>`
// (docs/adr/pages-render-links.md). main.tsx reads it before anything else
// runs, so the render page never mounts the app, and the token leaves the
// address before any request goes out. The rest of the render page loads
// with the editor (render-page.ts). `bootRenderPage` waits for that load
// under the page's load deadline. The deadline starts here because the code
// being loaded arms every other one, so a load that stalls would leave the
// page with no end state. `renderFailed` ends a page whose code didn't
// load, didn't load in time, or threw. Nothing here bounds the shell's own
// files: until main.tsx runs there is no deadline and no render state.
import { timer, type SchedulerLike } from "rxjs";
import { RENDER_REPORT_ID, RENDER_REPORT_LIMITS } from "../shared/render-report-limits.ts";
import type { RenderReport } from "../shared/render-report.ts";
import { applyTheme, type ResolvedTheme } from "./theme.ts";

export type RenderRoute = { pageId: string; token: string | null };

/**
 * How long a render page has to draw, from the moment the shell takes its
 * route. Its code's load spends from it first (`bootRenderPage`); the
 * exchange, the connect read, the socket and the draw get what is left
 * (render-machine.ts).
 */
export const RENDER_LOAD_MS = 20_000;
/** The failure when they take longer. */
export const RENDER_TIMEOUT = "render_timeout";
/** The failure of a page whose code didn't load, or threw as it started. */
export const RENDER_LOAD_FAILED = "render_load_failed";

const RENDER_PATH = /^\/render\/([^/]+)\/?$/;

/**
 * The render route at `location`, or null on any other path. Takes the token
 * from the fragment and removes the fragment from the address, keeping the
 * path and query.
 */
export function takeRenderRoute(
  location: Pick<Location, "pathname" | "search" | "hash">,
  history: Pick<History, "replaceState" | "state">,
): RenderRoute | null {
  const match = RENDER_PATH.exec(location.pathname);
  if (!match) return null;
  const token = new URLSearchParams(location.hash.slice(1)).get("t") || null;
  if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
  return { pageId: match[1], token };
}

/** `?theme=light|dark`, else the system preference. */
export function renderTheme(
  asked: string | null,
  matchMedia?: ((query: string) => { matches: boolean }) | null,
): ResolvedTheme {
  if (asked === "light" || asked === "dark") return asked;
  return matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** The wait for the render page's code. */
export type RenderBootState = "loading" | "started" | "ended";
export type RenderBootEvent = "loaded" | "failed" | "timedOut";

/**
 * The state after `event`. A `loading` wait takes each event: `loaded`
 * starts the page, and `failed` or `timedOut` ends it. A `started` page
 * takes `failed`, for a start that throws. No other pair changes the state,
 * so the load's late answer starts nothing on a page that already ended.
 */
export function renderBootTransition(
  state: RenderBootState,
  event: RenderBootEvent,
): RenderBootState {
  if (state === "loading") return event === "loaded" ? "started" : "ended";
  return state === "started" && event === "failed" ? "ended" : state;
}

/**
 * Start the render page once `load` answers its code, within `loadMs` of
 * this call. The root reads `loading` from here on. `start` gets the code
 * and the time left of `loadMs`, which is the page's own load deadline. A
 * load that takes longer ends the page failed `render_timeout`. A load that
 * rejects, or a start that throws or rejects, ends it `render_load_failed`.
 */
export function bootRenderPage<Code>(
  route: RenderRoute,
  window: Window,
  load: () => PromiseLike<Code>,
  start: (code: Code, loadMs: number) => unknown,
  { loadMs = RENDER_LOAD_MS, scheduler }: { loadMs?: number; scheduler?: SchedulerLike } = {},
) {
  const now = () => scheduler?.now() ?? Date.now();
  const began = now();
  let state: RenderBootState = "loading";
  /** Whether the wait took `event`. */
  const take = (event: RenderBootEvent) => {
    const before = state;
    state = renderBootTransition(state, event);
    return state !== before;
  };
  window.document.documentElement.dataset.renderState = "loading";
  const deadline = timer(loadMs, scheduler).subscribe(() => {
    if (take("timedOut"))
      renderFailed(route, window, "The Page didn't load in time.", RENDER_TIMEOUT);
  });
  void Promise.resolve()
    .then(load)
    .then((code) => {
      if (!take("loaded")) return;
      deadline.unsubscribe();
      return start(code, Math.max(0, loadMs - (now() - began)));
    })
    .catch((cause) => {
      if (!take("failed")) return;
      deadline.unsubscribe();
      renderFailed(route, window, cause);
    });
}

/** Run one step; a step that throws leaves the ones after it to run. */
const attempt = (step: () => void) => {
  try {
    step();
  } catch {}
};

/**
 * End a render page whose code didn't load, didn't load in time, or threw:
 * its theme, a sentence and a failed report (shared/render-report.ts)
 * whose error is `code` with `cause` as its message, unless the page
 * already ended. The root's state is written last and always, so the page
 * ends failed even when a step before it throws. A page whose address or
 * colour preference can't be read reports no view and draws light.
 */
export function renderFailed(
  route: RenderRoute,
  window: Window,
  cause: unknown,
  code = RENDER_LOAD_FAILED,
) {
  const { document, location } = window;
  const root = document.documentElement;
  if (root.dataset.renderState === "settled" || root.dataset.renderState === "failed") return;
  let viewId: string | null = null;
  let theme: ResolvedTheme = "light";
  attempt(() => {
    const params = new URLSearchParams(location.search);
    viewId = params.get("view")?.slice(0, RENDER_REPORT_LIMITS.id) || null;
    theme = renderTheme(params.get("theme"), window.matchMedia?.bind(window));
  });
  attempt(() => applyTheme({ mode: theme }, { document }));
  attempt(() => {
    const sentence = document.createElement("p");
    sentence.className = "render-failure";
    sentence.setAttribute("role", "alert");
    sentence.textContent = "This Page couldn't be drawn. Ask the agent for a new link.";
    (document.getElementById("root") ?? document.body).replaceChildren(sentence);
  });
  attempt(() => {
    const scroller = document.scrollingElement ?? root;
    const script = document.createElement("script");
    // The reader (shared/render-report.ts renderReportIn) takes the last start
    // tag carrying exactly `type="application/json"` and the report id, so the
    // report goes after everything a Page's content draws.
    script.type = "application/json";
    script.id = RENDER_REPORT_ID;
    // Each string is cut to the reader's limits; the code is a constant within
    // them.
    const { id, message } = RENDER_REPORT_LIMITS;
    const report: RenderReport = {
      version: 1,
      state: "failed",
      page_id: route.pageId.slice(0, id),
      view_id: viewId,
      theme,
      error: { code, message: String(cause).slice(0, message) },
      widgets: [],
      document: { width: scroller.scrollWidth, height: scroller.scrollHeight },
    };
    script.textContent = JSON.stringify(report).replace(/</g, "\\u003c");
    document.body.append(script);
  });
  root.dataset.renderState = "failed";
}
