// The render page's address, `/render/<page_id>[?view=…&theme=…]#t=<token>`
// (docs/adr/pages-render-links.md). main.tsx reads it before anything else
// runs, so the render page never mounts the app, and the token leaves the
// address before any request goes out. The rest of the render page loads
// with the editor (render-page.ts); `renderFailed` ends the page when that
// load fails.
import { applyTheme, type ResolvedTheme } from "./theme.ts";

export type RenderRoute = { pageId: string; token: string | null };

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

/**
 * End a render page whose code didn't load or run: its theme, a sentence and
 * a failed report (render-page.ts `RenderReport`), unless the page already
 * ended.
 */
export function renderFailed(route: RenderRoute, window: Window, cause: unknown) {
  const { document, location } = window;
  const root = document.documentElement;
  if (root.dataset.renderState === "settled" || root.dataset.renderState === "failed") return;
  const params = new URLSearchParams(location.search);
  const theme = renderTheme(params.get("theme"), window.matchMedia?.bind(window));
  applyTheme({ mode: theme }, { document });
  const sentence = document.createElement("p");
  sentence.className = "render-failure";
  sentence.setAttribute("role", "alert");
  sentence.textContent = "This Page couldn't be drawn. Ask the agent for a new link.";
  (document.getElementById("root") ?? document.body).replaceChildren(sentence);
  const scroller = document.scrollingElement ?? root;
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = "pages-render-report";
  script.textContent = JSON.stringify({
    version: 1,
    state: "failed",
    page_id: route.pageId,
    view_id: params.get("view") || null,
    theme,
    error: { code: "render_load_failed", message: String(cause) },
    widgets: [],
    document: { width: scroller.scrollWidth, height: scroller.scrollHeight },
  }).replace(/</g, "\\u003c");
  document.body.append(script);
  root.dataset.renderState = "failed";
}
