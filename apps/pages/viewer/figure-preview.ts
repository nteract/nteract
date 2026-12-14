import { imageAssetUrl, validAssetId } from "../shared/image-assets.ts";
import type { ViewSnapshots, ViewSnapshot } from "../shared/view-snapshot.ts";
import { themeStore } from "./theme.ts";

export function figurePreview(
  pageId: string | null,
  pictures: ViewSnapshots | undefined,
  id: string,
) {
  return figureImage(pageId, pictures?.[id]?.[themeStore.getSnapshot().resolved]);
}

export function figureImage(
  pageId: string | null,
  picture: Pick<ViewSnapshot, "asset_id" | "width" | "height"> | undefined,
) {
  if (!pageId || !picture || !validAssetId(picture.asset_id)) return null;
  return {
    src: imageAssetUrl(pageId, picture.asset_id),
    width: picture.width,
    height: picture.height,
    // Both card renderers request a 2x raster. Keep the plot's height as
    // the column narrows. Object-fit preserves its labels and aspect ratio.
    style: { height: Math.min(1200, Math.ceil(picture.height / 2)) + "px" },
    alt: "Saved figure preview",
  };
}
