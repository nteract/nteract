import { IMAGE_MAX_BYTES } from "../shared/image-assets.ts";
import type { ImageManifest } from "../model/read-content.ts";
import { HttpError } from "./auth.ts";
import { readPageImage, type AssetR2Bucket } from "./image-assets.ts";

/** Admission happens at the gateway before this storage-only enrichment. A
 * missing or oversized individual image does not discard the selected text. */
export async function mixedImageRead(
  bucket: AssetR2Bucket | undefined,
  pageId: string,
  manifest: ImageManifest,
  options: { max_images?: number; max_image_bytes?: number },
  signal: AbortSignal,
) {
  let remaining = options.max_image_bytes ?? IMAGE_MAX_BYTES;
  const limit = options.max_images ?? 4;
  const images: { type: "image"; mimeType: string; data: string }[] = [];
  for (const asset of manifest.assets) {
    asset.status = "omitted";
    if (images.length >= limit) {
      asset.reason = "image_limit";
      continue;
    }
    if (remaining === 0) {
      asset.reason = "image_byte_limit";
      continue;
    }
    try {
      const { size, ...image } = await readPageImage(
        bucket,
        pageId,
        asset.asset_id,
        signal,
        remaining,
      );
      remaining -= size;
      asset.status = "included";
      asset.content_index = images.length + 1; // MCP content[0] is the textual result.
      asset.mime_type = image.mimeType;
      asset.size_bytes = size;
      delete asset.reason;
      images.push(image);
    } catch (error) {
      // Do not downgrade authorization, abort, storage outages or corrupt data.
      if (!(error instanceof HttpError) || ![404, 413, 415].includes(error.status)) throw error;
      asset.reason =
        error.status === 404
          ? "asset_not_found"
          : error.status === 415
            ? "not_an_image"
            : "image_byte_limit";
    }
  }
  return images;
}
