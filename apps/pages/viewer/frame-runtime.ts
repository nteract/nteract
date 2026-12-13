// The frame runtime from this build (scripts/build-output.mjs writes it), in a
// chunk of its own that loads with the first view's frame. The output host
// serves only a bootstrap, so the runtime always matches this viewer. A failed
// load is not kept: Retry asks again.

let frameRuntimeText: Promise<string> | undefined;
export const loadFrameRuntime = () =>
  (frameRuntimeText ??= import("../.output-dist/frame-runtime.mjs").then(
    (m) => m.FRAME_RUNTIME,
    (error) => {
      frameRuntimeText = undefined;
      throw error;
    },
  ));

let frameRasterizerText: Promise<string> | undefined;
export const frameSnapshotRasterizer: import("./view-output.ts").SnapshotRasterizer = () =>
  (frameRasterizerText ??= import("../.output-dist/frame-rasterizer.mjs").then(
    (module) => module.FRAME_RASTERIZER,
    (error) => {
      frameRasterizerText = undefined;
      throw error;
    },
  ));
