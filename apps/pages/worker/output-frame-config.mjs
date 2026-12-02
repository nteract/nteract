// @ts-check
import { OUTPUT_FRAME_URL } from "../shared/anywidget-view.mjs";
import { libraryOrigin, outputFrameUrl } from "../shared/output-frame-config.mjs";
import { viewerCsp } from "../shared/viewer-csp.mjs";

/**
 * @typedef {{ fetch(request: Request): Promise<Response> }} AssetsFetcher
 */

/** @type {Record<string, string>} */
const ATTR_ESCAPES = { "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" };
/**
 * @param {string} value
 * @returns {string}
 */
const escapeAttribute = (value) => value.replace(/[&"<>]/g, (c) => ATTR_ESCAPES[c] ?? c);

/**
 * Configure the app shell at delivery, including shells used by link previews.
 * A configured shell names the output frame URL (`value`, or the build's
 * default) and, with `library`, the library origin views import the catalog
 * from (viewer/anywidget-view.mjs), with the CSP that admits both. Without
 * either setting the shell is the build's own. Asset bytes stay immutable;
 * configured HTML has no build-time validator.
 * @param {AssetsFetcher} assets
 * @param {string | undefined} value
 * @param {string} pageOrigin
 * @param {string | undefined} [library]
 * @param {string | undefined} [localPictureOrigin]
 * @returns {AssetsFetcher}
 */
export function outputFrameAssets(assets, value, pageOrigin, library, localPictureOrigin) {
  if (value === undefined && library === undefined && !localPictureOrigin) return assets;
  const frameUrl = outputFrameUrl(value ?? OUTPUT_FRAME_URL, pageOrigin);
  const libraries = library === undefined ? undefined : libraryOrigin(library);
  const meta =
    `<meta name="pages-output-frame-url" content="${escapeAttribute(frameUrl)}" />` +
    (libraries
      ? `<meta name="pages-library-origin" content="${escapeAttribute(libraries)}" />`
      : "");
  return {
    /**
     * @param {Request} request
     * @returns {Promise<Response>}
     */
    async fetch(request) {
      if (!["GET", "HEAD"].includes(request.method)) return assets.fetch(request);
      // Hashed JS/CSS/WASM and other files keep their normal cache behavior.
      const path = new URL(request.url).pathname;
      if (/\.[a-z0-9]+$/i.test(path) && !path.endsWith(".html")) return assets.fetch(request);
      const headers = new Headers(request.headers);
      for (const key of [
        "if-none-match",
        "if-modified-since",
        "if-match",
        "if-unmodified-since",
        "if-range",
        "range",
      ])
        headers.delete(key);
      const response = await assets.fetch(new Request(request, { method: "GET", headers }));
      if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/html"))
        return request.method === "HEAD" ? new Response(null, response) : response;
      const html = await response.text();
      const body = html.replace("</head>", () => `${meta}</head>`);
      const out = new Headers(response.headers);
      // Set this here even when the host's asset binding omits _headers.
      out.set("content-security-policy", viewerCsp(frameUrl, libraries, localPictureOrigin));
      for (const key of ["etag", "last-modified", "content-length", "content-encoding"])
        out.delete(key);
      out.set("cache-control", "no-store");
      return new Response(request.method === "HEAD" ? null : body, { status: 200, headers: out });
    },
  };
}
