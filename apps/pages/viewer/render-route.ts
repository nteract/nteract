// The render page's address, `/render/<page_id>[?view=…&theme=…]#t=<token>`
// (docs/adr/pages-render-links.md). main.tsx reads it before anything else
// runs, so the render page never mounts the app, and the token leaves the
// address before any request goes out. The rest of the render page loads
// with the editor (render-page.ts).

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
