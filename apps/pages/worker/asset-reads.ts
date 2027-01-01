import { HttpError } from "./auth.ts";
import { IMAGE_MAX_BYTES, IMAGE_MEDIA_TYPES, validAssetId } from "../shared/image-assets.ts";
import { SOURCE_REVISION_PATTERN, validSourceId } from "../shared/sources.ts";

const SOURCE_REVISION = new RegExp(SOURCE_REVISION_PATTERN);
const validSourceRevision = (rev: unknown): rev is string =>
  typeof rev === "string" && SOURCE_REVISION.test(rev) && Number.isSafeInteger(Number(rev));
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { ASSET_UPLOAD_TYPES } from "./asset-uploads.ts";
import { imageAssetKey, readPageImage, storedImageMetadata } from "./image-assets.ts";
import type { AssetR2Bucket } from "./image-assets.ts";
import { readDatasetPreview, PreviewUnavailable } from "./dataset-preview.ts";
import { utf8Prefix } from "./host-support.ts";
import { readImageBody } from "./image-assets.ts";

export const ASSET_TEXT_MAX_BYTES = 64 * 1024;
const SCOPE_HINT = "Keep the same page_id or project_id, never both.";
export function assetReadArguments(args: Record<string, unknown>) {
  if (
    Object.keys(args).some(
      (k) =>
        ![
          "page_id",
          "asset_id",
          "source_id",
          "source_revision",
          "representation",
          "max_bytes",
          "cursor",
        ].includes(k),
    )
  )
    throw new HttpError(400, "Unknown read_asset argument", "invalid_arguments");
  const hasAsset = Object.hasOwn(args, "asset_id");
  const hasSource = Object.hasOwn(args, "source_id");
  if (hasAsset === hasSource)
    throw new HttpError(
      400,
      `Supply exactly one asset_id or source_id. List sources with read_page(sources:true). ${SCOPE_HINT}`,
      "invalid_arguments",
    );
  if (hasAsset && !validAssetId(args.asset_id))
    throw new HttpError(
      400,
      `Invalid asset_id. Copy the asset_id from the upload or read_page response. For a named source, use source_id. ${SCOPE_HINT}`,
      "invalid_arguments",
    );
  if (hasSource && !validSourceId(args.source_id))
    throw new HttpError(
      400,
      `Invalid source_id. Copy the source_id from read_page(sources:true). ${SCOPE_HINT}`,
      "invalid_arguments",
    );
  if (args.source_revision !== undefined) {
    if (!hasSource)
      throw new HttpError(400, "source_revision requires source_id", "invalid_arguments");
    if (!validSourceRevision(args.source_revision))
      throw new HttpError(400, "Invalid source_revision", "invalid_arguments");
  }
  const representation = args.representation ?? "preview";
  if (!["inspect", "preview", "download"].includes(representation as string))
    throw new HttpError(400, "representation is inspect, preview or download", "invalid_arguments");
  if (
    args.cursor !== undefined &&
    (typeof args.cursor !== "string" || args.cursor.length > 256 || representation !== "preview")
  )
    throw new HttpError(400, "cursor is a Parquet preview continuation", "invalid_arguments");
  const maxBytes = args.max_bytes ?? IMAGE_MAX_BYTES;
  if (
    typeof maxBytes !== "number" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > IMAGE_MAX_BYTES
  )
    throw new HttpError(400, `max_bytes must be 1 to ${IMAGE_MAX_BYTES}`, "invalid_arguments");
  return { representation, maxBytes };
}
/** Called after the host's ordinary read admission. All R2 work stays outside its queue. */
export async function readAsset(
  bucket: AssetR2Bucket | undefined,
  pageId: string,
  assetId: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { representation, maxBytes } = assetReadArguments(args);
  if (!bucket) throw new HttpError(503, "Asset storage unavailable");
  const object = await bucket.head(imageAssetKey(pageId, assetId));
  if (!object) throw new HttpError(404, "Asset not found in this Page", "asset_not_found");
  const mime = object.httpMetadata?.contentType;
  if (!mime || !ASSET_UPLOAD_TYPES.includes(mime))
    throw new HttpError(415, "Unsupported stored media type", "unsupported_media_type");
  const dimensions = IMAGE_MEDIA_TYPES.includes(mime)
    ? storedImageMetadata(object, pageId, assetId)
    : undefined;
  const result: Record<string, unknown> = {
    page_id: pageId,
    asset_id: assetId,
    mime_type: mime,
    size: object.size,
    representation,
    ...(dimensions && { width: dimensions.width, height: dimensions.height }),
  };
  if (args.cursor !== undefined && mime !== PARQUET_MEDIA_TYPE)
    throw new HttpError(400, "cursor requires a Parquet asset", "invalid_arguments");
  if (representation !== "preview")
    return representation === "download" ? { ...result, delivery: "download" } : result;
  if (IMAGE_MEDIA_TYPES.includes(mime)) {
    if (object.size > maxBytes)
      return { ...result, delivery: "download", reason: "preview_budget" };
    const image = await readPageImage(bucket, pageId, assetId, signal, maxBytes);
    return {
      ...result,
      delivery: "inline",
      image_content: [{ type: image.type, mimeType: image.mimeType, data: image.data }],
    };
  }
  if (mime === PARQUET_MEDIA_TYPE) {
    try {
      const preview = await readDatasetPreview({
        bucket,
        key: imageAssetKey(pageId, assetId),
        assetId,
        maxBytes: Math.min(maxBytes, 32 * 1024),
        cursor: args.cursor as string | undefined,
        signal,
      });
      return { ...result, delivery: "inline", preview_kind: "parquet_rows", preview };
    } catch (error) {
      if (!(error instanceof PreviewUnavailable)) throw error;
      return {
        ...result,
        delivery: "download",
        reason: "preview_unavailable",
        preview_error: error.message,
      };
    }
  }
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript"
  ) {
    const limit = Math.min(maxBytes, ASSET_TEXT_MAX_BYTES);
    const length = Math.min(object.size, limit);
    const data = length
      ? await bucket.get(imageAssetKey(pageId, assetId), { range: { offset: 0, length } })
      : null;
    if (length && !data) throw new HttpError(404, "Asset not found", "asset_not_found");
    const bytes = data
      ? await readImageBody(new Response(data.body), { signal, maxBytes: length })
      : new Uint8Array();
    const truncated = object.size > bytes.length;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      truncated ? utf8Prefix(bytes, limit) : bytes,
    );
    return { ...result, delivery: "inline", preview_kind: "utf8_text", text, truncated };
  }
  return { ...result, delivery: "download", reason: "preview_unavailable" };
}
