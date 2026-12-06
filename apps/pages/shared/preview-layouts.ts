/** A cover can be fitted in full, cropped edge-to-edge, or fitted above a title. */
export const PREVIEW_LAYOUTS = Object.freeze(["fit", "fill", "caption"] as const);
export type PreviewLayout = (typeof PREVIEW_LAYOUTS)[number];
