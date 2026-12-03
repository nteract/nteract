import { EMPTY_STATE_ART, emptyArtPath } from "../shared/empty-state-art.ts";
import type { LibraryCatalogEnv } from "./library-catalog.ts";

const paths = new Map(EMPTY_STATE_ART.map((state) => [emptyArtPath(state), state]));

export async function emptyStateArt(request: Request, url: URL, env: LibraryCatalogEnv) {
  const state = paths.get(url.pathname);
  if (!state) return null;
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

  const configured = env[`PAGES_EMPTY_STATE_${state.toUpperCase()}_URL`];
  if (!url.searchParams.has("default") && typeof configured === "string") {
    const asset = URL.parse(configured);
    if (
      asset?.protocol === "https:" &&
      !asset.username &&
      !asset.password &&
      !(asset.origin === url.origin && paths.has(asset.pathname))
    )
      return new Response(null, {
        status: 302,
        headers: {
          Location: asset.href,
          "Cache-Control": "public, max-age=300",
          "Referrer-Policy": "no-referrer",
        },
      });
  }
  return env.ASSETS.fetch(request);
}
