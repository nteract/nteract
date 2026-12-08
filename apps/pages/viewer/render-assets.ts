// The one address base a render page (render-page.ts) reads Page data from.
// A Page stores its images' and pinned datasets' addresses as signed-in
// routes (`/api/pages/<page_id>/assets/<asset_id>`, shared/image-assets.ts);
// the render cookie reaches only `/render/<page_id>/`. An address of this
// Page's own asset maps to `/render/<page_id>/assets/<asset_id>`. Anything
// else, another Page's asset or any other URL, maps to nothing: it draws as
// unavailable and is never requested.
import { parseAssetPath } from "../shared/dataset-assets.ts";

export type RenderAssets = {
  /** The render address for a stored asset address, or null. */
  address(url: unknown): string | null;
  /** `fetch` over `address`: refuses, with no request, a URL it maps to null. */
  request: typeof fetch;
};

/** What `request` rejects with for an address outside the mapping. */
export const RENDER_ASSET_REFUSED = "This asset isn't on this Page.";

/**
 * The render page's asset mapping for `pageId`. `origin` is the page's own:
 * an absolute same-origin address maps as its path does. `fetcher` makes the
 * requests the mapping allows.
 */
export function renderAssets(
  pageId: string,
  {
    origin = globalThis.location?.origin,
    fetcher = (input, init) => globalThis.fetch(input, init),
  }: { origin?: string; fetcher?: typeof fetch } = {},
): RenderAssets {
  const address = (url: unknown): string | null => {
    if (typeof url !== "string") return null;
    let path: string = url;
    if (!url.startsWith("/")) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return null;
      }
      if (!origin || parsed.origin !== origin || parsed.search || parsed.hash) return null;
      path = parsed.pathname;
    }
    const asset = parseAssetPath(path);
    if (!asset || asset.pageId !== pageId) return null;
    return `/render/${encodeURIComponent(pageId)}/assets/${asset.assetId}`;
  };
  const request: typeof fetch = (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const mapped = address(url);
    if (!mapped) return Promise.reject(new TypeError(RENDER_ASSET_REFUSED));
    return fetcher(mapped, { ...init, credentials: "same-origin" });
  };
  return { address, request };
}
