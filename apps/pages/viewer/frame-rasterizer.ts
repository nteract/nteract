// The output frame's fallback rasterizer: it draws a view that registered no
// snapshot handler (an executable view) for a card picture. It never runs in
// the viewer. scripts/build-output.mjs bundles it, modern-screenshot
// included, into one ES module with no imports (FRAME_RASTERIZER); a card
// snapshot sends that text with its request, and the frame runtime imports it
// from a blob: URL and calls the default export with the frame's body
// (@nteract/output-frame src/snapshot.ts).
//
// The frame may sit outside anything the user sees, where a browser can
// throttle requestAnimationFrame. Nothing here waits on a frame callback
// alone: every wait is bounded by a timer.
import { createContext, domToCanvas } from "modern-screenshot";

export type OutputSnapshot = import("@nteract/output-frame").OutputSnapshot;
export type SettleOptions = { quietMs?: number; capMs?: number };

/** The tallest top of a view a card picture holds, in CSS px. */
export const MAX_CAPTURE_HEIGHT = 960;
/** How long the view's DOM stays unchanged before it counts as drawn. */
const QUIET_MS = 150;
/** The longest the view gets to settle, fonts included. */
const SETTLE_MS = 2_000;
/** How long one image, stylesheet or font may take to load for the picture. */
const RESOURCE_TIMEOUT_MS = 2_000;
/** How long a frame callback may take before the draw goes ahead without it. */
const FRAME_MS = 50;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Resolves once `root`'s document has loaded its fonts and `root` has had no
 * DOM mutation for `quietMs`, or after `capMs` in all, whichever comes first.
 */
export async function settle(
  root: HTMLElement,
  { quietMs = QUIET_MS, capMs = SETTLE_MS }: SettleOptions = {},
): Promise<void> {
  const doc = root.ownerDocument;
  let cap: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => (cap = setTimeout(resolve, capMs)));
  try {
    const fonts = doc.fonts?.ready.then(
      () => {},
      () => {},
    );
    await Promise.race([fonts ?? Promise.resolve(), deadline]);
    const Observer = doc.defaultView?.MutationObserver;
    if (!Observer) return;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    await Promise.race([
      deadline,
      new Promise<void>((resolve) => {
        quiet = setTimeout(resolve, quietMs);
        observer = new Observer(() => {
          clearTimeout(quiet);
          quiet = setTimeout(resolve, quietMs);
        });
        observer.observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
      }),
    ]);
    clearTimeout(quiet);
    observer?.disconnect();
  } finally {
    clearTimeout(cap);
  }
}

/** One frame callback, so the last layout lands, or FRAME_MS if none comes. */
function nextFrame(win: Window | null): Promise<void> {
  if (typeof win?.requestAnimationFrame !== "function") return delay(FRAME_MS);
  return Promise.race([
    new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve())),
    delay(FRAME_MS),
  ]);
}

/** The first opaque background from `root` up to the document element, if any. */
function backgroundColor(root: HTMLElement): string | null {
  const win = root.ownerDocument.defaultView;
  for (let element: HTMLElement | null = root; element; element = element.parentElement) {
    const color = win?.getComputedStyle(element).backgroundColor;
    if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") return color;
  }
  return null;
}

/**
 * `root` drawn as a PNG at `scale`: its full width and its natural height up
 * to MAX_CAPTURE_HEIGHT, with `width` and `height` in CSS px. Null when it
 * has no size or cannot be drawn. It never throws.
 */
export default async function rasterize(
  root: HTMLElement,
  { scale }: { scale: number },
): Promise<OutputSnapshot | null> {
  try {
    await settle(root);
    await nextFrame(root.ownerDocument.defaultView);
    const rect = root.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.min(
      MAX_CAPTURE_HEIGHT,
      Math.ceil(Math.max(rect.height, root.scrollHeight)),
    );
    if (width < 1 || height < 1) return null;
    const context = await createContext(root, {
      width,
      height,
      scale,
      backgroundColor: backgroundColor(root),
      timeout: RESOURCE_TIMEOUT_MS,
      // Nothing below the picture's bottom edge is cloned or loaded.
      filter: (node) =>
        node.nodeType !== 1 || (node as Element).getBoundingClientRect().top < rect.top + height,
      autoDestruct: true,
    });
    // modern-screenshot reads each element's default style from a srcdoc
    // iframe it appends. In the sandboxed output frame (no allow-same-origin)
    // that iframe is cross-origin and reading it throws. A sandbox iframe with
    // no window gives no defaults, so every computed style is copied inline.
    context.sandbox = root.ownerDocument.createElement("iframe");
    const canvas = await domToCanvas(context);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return null;
    return {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      width: Math.round(canvas.width / scale) || 1,
      height: Math.round(canvas.height / scale) || 1,
    };
  } catch (error) {
    console.error("Frame rasterizer failed", error);
    return null;
  }
}
