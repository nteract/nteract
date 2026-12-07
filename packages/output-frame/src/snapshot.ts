import type { Awaitable, OutputSnapshot } from "./types.ts";

// The frame's answer to a snapshot request. A handler the view registered
// with `host.onSnapshot` draws it. A view with none is drawn by the host's
// rasterizer, when the request carries one: the source text of an ES module
// whose default export is a SnapshotRasterizer. Either result is checked the
// same way before it leaves the frame.

export type SnapshotHandler = (options: { scale: number }) => Awaitable<OutputSnapshot | null>;
export type SnapshotRasterizer = (
  root: HTMLElement,
  options: { scale: number },
) => Awaitable<OutputSnapshot | null>;
export type SnapshotRequest = {
  handler: SnapshotHandler | null;
  rasterizer: unknown;
  scale: unknown;
  root: HTMLElement;
};

/** The largest PNG the frame answers with. The host checks its own bound too. */
const MAX_FRAME_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** The largest scale the frame draws at. */
const MAX_SCALE = 4;

/** The scale to draw at: the requested one within (0, MAX_SCALE], else 2. */
export const snapshotScale = (scale: unknown): number =>
  typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? Math.min(scale, MAX_SCALE) : 2;

/** A drawn snapshot in a buffer of its own, or null when it is not one. */
export function frameSnapshot(result: unknown): OutputSnapshot | null {
  if (result === null || typeof result !== "object") return null;
  const { bytes, width, height } = result as Partial<OutputSnapshot>;
  if (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 8 &&
    bytes.byteLength <= MAX_FRAME_SNAPSHOT_BYTES &&
    typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isFinite(height) &&
    height > 0
  )
    return { bytes: new Uint8Array(bytes), width, height };
  return null;
}

/**
 * Answers snapshot requests for one frame. `importModule` imports module
 * source text (the runtime imports it from a blob: URL). The rasterizer's
 * module is imported once and kept for the frame's lifetime; a failed import
 * is not kept, so a later request tries again. A request whose rasterizer
 * text differs replaces the kept module.
 */
export function snapshotAnswer(
  importModule: (text: string) => Promise<unknown>,
): (request: SnapshotRequest) => Promise<OutputSnapshot | null> {
  let kept: { text: string; rasterizer: Promise<SnapshotRasterizer> } | undefined;

  const load = (text: string): Promise<SnapshotRasterizer> => {
    if (kept?.text === text) return kept.rasterizer;
    const rasterizer = importModule(text).then((module) => {
      const draw = (module as { default?: unknown } | null)?.default;
      if (typeof draw !== "function") throw Error("A rasterizer's default export is a function.");
      return draw as SnapshotRasterizer;
    });
    const entry = { text, rasterizer };
    kept = entry;
    rasterizer.catch(() => {
      if (kept === entry) kept = undefined;
    });
    return rasterizer;
  };

  return async ({ handler, rasterizer, scale, root }) => {
    const options = { scale: snapshotScale(scale) };
    if (handler) return frameSnapshot(await handler(options));
    if (typeof rasterizer !== "string" || !rasterizer) return null;
    const draw = await load(rasterizer);
    return frameSnapshot(await draw(root, options));
  };
}
