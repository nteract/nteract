import { EMPTY_STATE_ART, emptyArtPath } from "../shared/empty-state-art.ts";
import type { LibraryCatalogEnv } from "./library-catalog.ts";

const paths = new Map(EMPTY_STATE_ART.map((state) => [emptyArtPath(state), state]));

export async function emptyStateArt(request: Request, url: URL, env: LibraryCatalogEnv) {
  const state = paths.get(url.pathname);
  if (!state) return null;
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

  const selected = env.PAGES_EMPTY_STATE_ART;
  if (
    !url.searchParams.has("default") &&
    typeof selected === "string" &&
    selected.split(",").some((item) => item.trim() === state) &&
    env.PAGES_ASSETS
  ) {
    const key = `brand/empty-states/${state}.webp`;
    try {
      const head = request.method === "HEAD";
      const object = head ? await env.PAGES_ASSETS.head(key) : await env.PAGES_ASSETS.get(key);
      if (object)
        return new Response(head ? null : object.body, {
          headers: {
            "Content-Type": "image/webp",
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
          },
        });
    } catch {
      // Branded artwork is optional even during a bucket outage.
    }
  }
  return env.ASSETS.fetch(request);
}
