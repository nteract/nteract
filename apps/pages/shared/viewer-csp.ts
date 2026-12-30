import { OUTPUT_FRAME_URL } from "./output-view.ts";

// Cloudflare injects either the exact file or a version beneath it.
const beacon = "https://static.cloudflareinsights.com/beacon.min.js";

// The bundled Worker rebuilds the policy even when ASSETS omits _headers.
/* global __PAGES_BOOTSTRAP_SHA256__ */
const bootstrap =
  typeof __PAGES_BOOTSTRAP_SHA256__ === "string" ? __PAGES_BOOTSTRAP_SHA256__ : undefined;

// Build-time default and deployment-time shell use the same policy. A
// deployment that names a library origin reads catalog manifests from it.
export const viewerCsp = (
  frameUrl: string = OUTPUT_FRAME_URL,
  {
    libraryOrigin,
    localPictureOrigin,
    cloudflareWebAnalytics,
    bootstrapSha256 = bootstrap,
  }: {
    libraryOrigin?: string | null;
    /** The validated HTTP loopback authsu issuer. */
    localPictureOrigin?: string | null;
    cloudflareWebAnalytics?: boolean;
    bootstrapSha256?: string;
  } = {},
) =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${bootstrapSha256 ? ` 'sha256-${bootstrapSha256}'` : ""}${cloudflareWebAnalytics ? ` ${beacon} ${beacon}/` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:${localPictureOrigin ? " " + localPictureOrigin : ""}; media-src 'self' blob:; connect-src 'self'${libraryOrigin ? " " + libraryOrigin : ""}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src ${new URL(frameUrl).origin}`;
