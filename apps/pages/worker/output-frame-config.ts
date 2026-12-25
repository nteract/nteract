import { OUTPUT_FRAME_URL } from "../shared/output-view.ts";
import { libraryOrigin, outputFrameUrl } from "../shared/output-frame-config.ts";
import { trustedParent, viewerCsp } from "../shared/viewer-csp.ts";

export type AssetsFetcher = { fetch(request: Request): Promise<Response> };

const ATTR_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  '"': "&quot;",
  "<": "&lt;",
  ">": "&gt;",
};

const escapeAttribute = (value: string): string =>
  value.replace(/[&"<>]/g, (c) => ATTR_ESCAPES[c] ?? c);

/**
 * Configure the app shell at delivery, including shells used by link previews.
 * A configured shell names the output frame URL (`value`, or the build's
 * default) and, with `library`, the library origin views import the catalog
 * from (viewer/module-view.ts), with the CSP that admits both. With no
 * deployment overrides the shell uses its build-time policy. Asset bytes stay immutable;
 * configured HTML has no build-time validator.
 */
export function outputFrameAssets(
  assets: AssetsFetcher,
  value: string | undefined,
  pageOrigin: string,
  library?: string | undefined,
  localPictureOrigin?: string | undefined,
  cloudflareWebAnalytics = false,
  embedOrigin?: string,
): AssetsFetcher {
  const parent = trustedParent(embedOrigin, pageOrigin, value ?? OUTPUT_FRAME_URL);
  if (
    value === undefined &&
    library === undefined &&
    !localPictureOrigin &&
    !cloudflareWebAnalytics &&
    !parent
  )
    return assets;
  const frameUrl = outputFrameUrl(value ?? OUTPUT_FRAME_URL, pageOrigin);
  const libraries = library === undefined ? undefined : libraryOrigin(library);
  const meta =
    `<meta name="pages-output-frame-url" content="${escapeAttribute(frameUrl)}" />` +
    (libraries
      ? `<meta name="pages-library-origin" content="${escapeAttribute(libraries)}" />`
      : "");
  return {
    async fetch(request: Request): Promise<Response> {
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
      out.set(
        "content-security-policy",
        viewerCsp(frameUrl, libraries, localPictureOrigin, cloudflareWebAnalytics, parent),
      );
      for (const key of ["etag", "last-modified", "content-length", "content-encoding"])
        out.delete(key);
      out.set("cache-control", "no-store");
      return new Response(request.method === "HEAD" ? null : body, { status: 200, headers: out });
    },
  };
}
