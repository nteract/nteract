import { OUTPUT_FRAME_URL } from "./anywidget-view.ts";

// Build-time default and deployment-time shell use the same policy. A
// deployment that names a library origin reads catalog manifests from it.
/**
 * @param localPictureOrigin The validated HTTP loopback authsu issuer.
 */
export const viewerCsp = (
  frameUrl: string = OUTPUT_FRAME_URL,
  libraryOrigin?: string | null,
  localPictureOrigin?: string | null,
) =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:${localPictureOrigin ? " " + localPictureOrigin : ""}; media-src 'self' blob:; connect-src 'self'${libraryOrigin ? " " + libraryOrigin : ""}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src ${new URL(frameUrl).origin}`;
