import { OUTPUT_FRAME_URL } from "./output-view.ts";

// Cloudflare injects either the exact file or a version beneath it.
const beacon = "https://static.cloudflareinsights.com/beacon.min.js";

const localOrigin = /^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/;

// Validate before opting out of static asset handling. Never trust a local
// process on a visitor's machine or the host running user-authored figures.
export function trustedParent(value: string | undefined, pageOrigin: string, frameUrl: string) {
  if (!value || !URL.canParse(value)) return;
  const parent = new URL(value);
  if (parent.origin !== value || parent.origin === new URL(frameUrl).origin) return;
  if (localOrigin.test(pageOrigin) && localOrigin.test(value)) return parent;
  if (parent.protocol !== "https:" || !/^[a-z0-9.-]+$/.test(parent.hostname)) return;
  const hostname = parent.hostname.replace(/\.+$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127."))
    return;
  return parent;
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
  parent?: URL,
) =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${cloudflareWebAnalytics ? ` ${beacon} ${beacon}/` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:${localPictureOrigin ? " " + localPictureOrigin : ""}; media-src 'self' blob:; connect-src 'self'${libraryOrigin ? " " + libraryOrigin : ""}; object-src 'none'; base-uri 'none'; frame-ancestors ${parent?.origin ?? "'none'"}; frame-src ${new URL(frameUrl).origin}`;
