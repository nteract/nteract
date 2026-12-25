import { OUTPUT_FRAME_URL } from "./output-view.ts";

// Cloudflare injects either the exact file or a version beneath it.
const beacon = "https://static.cloudflareinsights.com/beacon.min.js";

// A trusted parent is a deployment decision, never a URL supplied by the reader.
// In particular the sandbox hosting user-authored views must not frame the app.
function frameAncestors(value: string | undefined, outputOrigin: string, pageOrigin?: string) {
  if (
    value &&
    ((pageOrigin &&
      /^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(pageOrigin) &&
      /^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(value)) ||
      /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(value)) &&
    URL.canParse(value) &&
    new URL(value).origin === value &&
    value !== outputOrigin
  )
    return value;
  return "'none'";
}

// Build-time default and deployment-time shell use the same policy. A
// deployment that names a library origin reads catalog manifests from it.
/**
 * @param localPictureOrigin The validated HTTP loopback authsu issuer.
 */
export const viewerCsp = (
  frameUrl: string = OUTPUT_FRAME_URL,
  libraryOrigin?: string | null,
  localPictureOrigin?: string | null,
  cloudflareWebAnalytics = false,
  embedOrigin?: string,
  pageOrigin?: string,
) =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${cloudflareWebAnalytics ? ` ${beacon} ${beacon}/` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:${localPictureOrigin ? " " + localPictureOrigin : ""}; media-src 'self' blob:; connect-src 'self'${libraryOrigin ? " " + libraryOrigin : ""}; object-src 'none'; base-uri 'none'; frame-ancestors ${frameAncestors(embedOrigin, new URL(frameUrl).origin, pageOrigin)}; frame-src ${new URL(frameUrl).origin}`;
