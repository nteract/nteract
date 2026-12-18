import { ASSET_EXTENSIONS } from "./asset-uploads.ts";
import { base64 } from "../shared/base64.ts";
import { byteRange } from "../shared/byte-range.ts";
import {
  ESM_MEDIA_TYPE,
  CSS_MEDIA_TYPE,
  JSON_MEDIA_TYPE,
  CSV_MEDIA_TYPE,
  OUTPUT_ASSET_TYPES,
} from "../shared/anywidget-view.ts";
import { inspectOutputAsset } from "../shared/output-assets.ts";
import { authenticate, HttpError, errorResponse } from "./auth.ts";
import { BodyTooLargeError, readBoundedBytes } from "./http-safety.ts";
import { validPageId } from "./registration.ts";
import { setResponseHeaders } from "./response-headers.ts";
import {
  IMAGE_MAX_BYTES,
  IMAGE_MAX_DIMENSION,
  IMAGE_MAX_PIXELS,
  IMAGE_MEDIA_TYPES,
  validAssetId,
  imageAssetUrl,
} from "../shared/image-assets.ts";
import {
  DATAFRAME_MEDIA_TYPES,
  DATASET_MAX_BYTES,
  PARQUET_MEDIA_TYPE,
} from "../shared/dataset-assets.ts";
import {
  ImageValidationError,
  inspectImage as inspectImageContainer,
} from "../shared/inspect-image.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesR2Bucket = import("../types/pages.d.ts").PagesR2Bucket;
export type PagesR2Object = import("../types/pages.d.ts").PagesR2Object;
export type AssetR2Object = PagesR2Object & {
  httpEtag?: string;
  range?: { offset?: number; length?: number };
};
export type AssetR2Bucket = Omit<PagesR2Bucket, "head" | "get" | "put"> & {
  head(key: string): Promise<AssetR2Object | null>;
  get(key: string, options?: Record<string, unknown>): Promise<AssetR2Object | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: Record<string, unknown>,
  ): Promise<AssetR2Object | null>;
};
export type InspectedAsset = { mime_type: string; width?: number; height?: number };
export type StoredImageMetadata = {
  asset_id: string;
  asset_url: string;
  mime_type: string;
  width: number;
  height: number;
  size: number;
};
export type StoredDatasetMetadata = {
  asset_id: string;
  asset_url: string;
  mime_type: string;
  size: number;
  width?: undefined;
  height?: undefined;
};
export type PersistedAsset = {
  asset_id: string;
  url: string;
  mime_type: string;
  size: number;
  width?: number;
  height?: number;
};
export type UploadExpectation = {
  content_type?: string;
  size?: number;
  source?: unknown;
};

export const imageAssetKey = (pageId: string, assetId: string): string =>
  `pages/${pageId}/assets/${assetId}`;
/**
 * The Page's public preview record (published-preview.ts). It sits outside the
 * Page's asset prefix, so listing or deleting uploads never touches it.
 */
export const previewRecordKey = (pageId: string): string => `public-previews/p/${pageId}`;
/** Listing pages one deletion reads. R2 lists up to 1,000 keys a page. */
const ASSET_DELETE_PAGES = 16;

/**
 * Delete a Page's uploaded images and datasets: every key under its asset
 * prefix that at most ASSET_DELETE_PAGES listing pages find. A bucket that
 * can't list deletes nothing. Bytes an upload stores after this runs stay
 * unreferenced; no deleted Page serves them.
 */
export async function deleteUploadedAssets(
  bucket: PagesR2Bucket | null | undefined,
  pageId: string,
): Promise<void> {
  if (typeof bucket?.list !== "function") return;

  let cursor: string | undefined;
  for (let page = 0; page < ASSET_DELETE_PAGES; page++) {
    const listed = await bucket.list({ prefix: imageAssetKey(pageId, ""), cursor });
    const keys = (listed.objects ?? [])
      .map((object) => object.key)
      .filter((key) => typeof key === "string");
    if (keys.length) await bucket.delete(keys);
    if (!listed.truncated) return;
    cursor = listed.cursor;
  }
}

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

/**
 * Validate raster containers and dimensions without decoding pixels in the Worker.
 */
export function inspectImage(bytes: Uint8Array): {
  mime_type: string;
  width: number;
  height: number;
} {
  try {
    return inspectImageContainer(bytes);
  } catch (error) {
    if (error instanceof ImageValidationError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

/** Read one uploaded raster after the Page host admits the caller. */
export async function readPageImage(
  bucket: AssetR2Bucket | undefined,
  pageId: string,
  assetId: unknown,
  signal: AbortSignal,
  remaining = IMAGE_MAX_BYTES,
) {
  if (!validAssetId(assetId))
    throw new HttpError(400, "Expected an image asset_id", "invalid_arguments");
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");
  const object = await bucket.get(imageAssetKey(pageId, assetId));
  if (!object) throw new HttpError(404, "Image not found in this Page", "image_not_found");
  if (!IMAGE_MEDIA_TYPES.includes(object.httpMetadata?.contentType ?? ""))
    throw new HttpError(415, "The selected asset is not an image", "unsupported_media_type");
  const metadata = storedImageMetadata(object, pageId, assetId);
  if (metadata.size > remaining)
    throw new HttpError(
      413,
      "Selected images exceed 5 MiB. Read a smaller passage or use read_asset.",
    );
  const bytes = await readImageBody(new Response(object.body), { signal, maxBytes: metadata.size });
  if (bytes.length !== metadata.size) throw new Error("Stored image size mismatch");
  return {
    type: "image" as const,
    mimeType: metadata.mime_type,
    data: base64(bytes),
    size: metadata.size,
  };
}

const PARQUET_MAGIC = "PAR1";

function invalidParquet(): never {
  throw new HttpError(415, "Use a valid, unencrypted Parquet file");
}

/**
 * Check the Parquet container: `PAR1` at both ends and a footer length that
 * fits between them. Encrypted-footer files end in `PARE` and are refused.
 * The Worker never decodes the Thrift footer or any column data; readers
 * decode it in the browser.
 */
export function inspectParquet(bytes: unknown): { mime_type: string } {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) invalidParquet();
  if (ascii(bytes, 0, 4) !== PARQUET_MAGIC || ascii(bytes, bytes.length - 4, 4) !== PARQUET_MAGIC)
    invalidParquet();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footer = view.getUint32(bytes.length - 8, true);
  if (footer === 0 || footer > bytes.length - 12) invalidParquet();
  return { mime_type: PARQUET_MEDIA_TYPE };
}

/**
 * The upload route's check: a raster image or a Parquet dataset, chosen by
 * the leading bytes. `expected` is the content type an upload capability
 * bound, if any: bytes that are neither kind are refused with what that
 * upload takes.
 */
export function inspectAsset(bytes: Uint8Array, expected?: string): InspectedAsset {
  if (expected !== undefined && (OUTPUT_ASSET_TYPES as readonly string[]).includes(expected)) {
    try {
      return inspectOutputAsset(bytes, expected);
    } catch (error) {
      throw new HttpError(415, error instanceof Error ? error.message : String(error));
    }
  }
  if (bytes instanceof Uint8Array && bytes.length >= 4 && ascii(bytes, 0, 4) === PARQUET_MAGIC)
    return inspectParquet(bytes);
  try {
    return inspectImage(bytes);
  } catch (error) {
    if ((error as { status?: number } | null | undefined)?.status !== 415) throw error;
    if (expected === PARQUET_MEDIA_TYPE)
      throw new HttpError(
        415,
        "This upload URL takes a Parquet file, and this file isn't one. Send a valid, unencrypted Parquet file.",
      );
    if (expected !== undefined && (IMAGE_MEDIA_TYPES as readonly string[]).includes(expected))
      throw error;
    throw new HttpError(415, "Use a valid, static PNG, JPEG, or WebP image, or a Parquet file");
  }
}

const IMAGE_TOO_LARGE = "Images must be 5 MiB or smaller";
const ASSET_MAX_BYTES = Math.max(IMAGE_MAX_BYTES, DATASET_MAX_BYTES);

export async function readImageBody(
  source: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  {
    signal,
    tooLarge = IMAGE_TOO_LARGE,
    maxBytes = IMAGE_MAX_BYTES,
  }: { signal?: AbortSignal; tooLarge?: string; maxBytes?: number } = {},
): Promise<Uint8Array> {
  const length = source.headers.get("content-length");
  const invalidLength = length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes);
  if (!source.body)
    throw invalidLength ? new HttpError(413, tooLarge) : new HttpError(400, "Image bytes required");
  if (signal?.aborted) {
    // Cancellation must not hold the request open if an upstream stream stalls.
    void source.body.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (invalidLength) {
    void source.body.cancel().catch(() => {});
    throw new HttpError(413, tooLarge);
  }
  try {
    return await readBoundedBytes(source.body, maxBytes, { signal, awaitCancel: false });
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new HttpError(413, tooLarge);
    if (signal?.aborted) throw signal.reason ?? new HttpError(408, "Image transfer canceled");
    throw error;
  }
}

const ASSET_HEADERS: readonly [string, string][] = [
  ["X-Content-Type-Options", "nosniff"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
];

/**
 * Mark a response as private and uncacheable: refusals, errors and upload
 * results. Refusals passed through from the Page host arrive with immutable
 * headers, so the result may be a copy.
 */
export function privateImageResponse(response: Response): Response {
  return setResponseHeaders(response, [["Cache-Control", "private, no-store"], ...ASSET_HEADERS]);
}

/**
 * Mark asset bytes the caller was just allowed to read. An asset URL names
 * the SHA-256 of its bytes, so a browser may keep them without revalidating.
 * Each request that reaches the Worker is still access-checked; bytes already
 * in a reader's cache stay there after their access is revoked. Shared caches
 * never store them.
 */
export function servedAssetResponse(response: Response): Response {
  return setResponseHeaders(response, [
    ["Cache-Control", "private, max-age=31536000, immutable"],
    ...ASSET_HEADERS,
  ]);
}

export function storedImageMetadata(
  object: AssetR2Object | null | undefined,
  pageId: string,
  assetId: string,
): StoredImageMetadata {
  const metadata = object?.customMetadata;
  const contentType = object?.httpMetadata?.contentType;
  const width = Number(metadata?.width),
    height = Number(metadata?.height);
  if (
    !object ||
    typeof contentType !== "string" ||
    !(IMAGE_MEDIA_TYPES as readonly string[]).includes(contentType) ||
    !Number.isInteger(object.size) ||
    object.size < 12 ||
    object.size > IMAGE_MAX_BYTES ||
    metadata?.page_id !== pageId ||
    metadata?.hash !== assetId ||
    !/^[1-9]\d*$/.test(metadata?.width ?? "") ||
    !/^[1-9]\d*$/.test(metadata?.height ?? "") ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width > IMAGE_MAX_DIMENSION ||
    height > IMAGE_MAX_DIMENSION ||
    width * height > IMAGE_MAX_PIXELS
  )
    throw new HttpError(500, "Invalid stored image metadata");
  return {
    asset_id: assetId,
    asset_url: imageAssetUrl(pageId, assetId),
    mime_type: contentType,
    width,
    height,
    size: object.size,
  };
}

function storedDatasetMetadata(
  object: AssetR2Object | null | undefined,
  pageId: string,
  assetId: string,
): StoredDatasetMetadata {
  const metadata = object?.customMetadata;
  const contentType = object?.httpMetadata?.contentType;
  if (
    !object ||
    typeof contentType !== "string" ||
    ![PARQUET_MEDIA_TYPE, ...OUTPUT_ASSET_TYPES].includes(contentType) ||
    !Number.isInteger(object.size) ||
    object.size < 1 ||
    object.size > DATASET_MAX_BYTES ||
    metadata?.page_id !== pageId ||
    metadata?.hash !== assetId ||
    metadata?.width !== undefined ||
    metadata?.height !== undefined
  )
    throw new HttpError(500, "Invalid stored dataset metadata");
  return {
    asset_id: assetId,
    asset_url: imageAssetUrl(pageId, assetId),
    mime_type: contentType,
    size: object.size,
  };
}

const isDataset = (object: AssetR2Object | null | undefined): boolean => {
  const contentType = object?.httpMetadata?.contentType;
  return (
    typeof contentType === "string" &&
    [PARQUET_MEDIA_TYPE, ...OUTPUT_ASSET_TYPES].includes(contentType)
  );
};

const storedAssetMetadata = (
  object: AssetR2Object | null | undefined,
  pageId: string,
  assetId: string,
): StoredImageMetadata | StoredDatasetMetadata =>
  isDataset(object)
    ? storedDatasetMetadata(object, pageId, assetId)
    : storedImageMetadata(object, pageId, assetId);

/**
 * Resolve only a validated immutable asset in this Page. The caller must enforce
 * current Page access; this helper never grants access or reads another Page.
 * Images are retained for undo/offline peers, so HEAD is enough to preflight
 * insertion without downloading their bytes through the document queue.
 */
export async function requireStoredImageAsset(
  bucket: AssetR2Bucket | null | undefined,
  { pageId, assetId }: { pageId: string; assetId: string },
): Promise<StoredImageMetadata> {
  if (!validPageId(pageId) || !validAssetId(assetId))
    throw new HttpError(400, "Invalid image reference");
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");
  const stored = await bucket.head(imageAssetKey(pageId, assetId));
  if (!stored) throw new HttpError(404, "Image not found in this Page", "image_not_found");
  if (isDataset(stored))
    throw new HttpError(
      415,
      "This asset is a Parquet dataset, not an image. Show it with insert_node.",
    );
  return storedImageMetadata(stored, pageId, assetId);
}

/**
 * Resolve a validated dataset asset in this Page for insert_node and
 * set_source, with HEAD only. Like requireStoredImageAsset, the caller
 * enforces Page access. `mediaType`, when given, is the one the dataset must
 * be stored as; without it the stored record's `mime_type` is the answer.
 */
export async function requireStoredDatasetAsset(
  bucket: AssetR2Bucket | null | undefined,
  {
    pageId,
    assetId,
    mediaType = PARQUET_MEDIA_TYPE,
  }: { pageId: string; assetId: string; mediaType?: string | null },
): Promise<StoredDatasetMetadata> {
  if (!validPageId(pageId) || !validAssetId(assetId))
    throw new HttpError(400, "Invalid dataset reference");
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");
  const stored = await bucket.head(imageAssetKey(pageId, assetId));
  if (!stored) throw new HttpError(404, "Dataset not found in this Page", "dataset_not_found");
  if (!isDataset(stored))
    throw new HttpError(415, "This asset is an image, not a dataset. Place it with insert_image.");
  const dataset = storedDatasetMetadata(stored, pageId, assetId);
  if (mediaType != null && dataset.mime_type !== mediaType)
    throw new HttpError(415, `This dataset is ${dataset.mime_type}, not ${mediaType}`);
  return dataset;
}

const uploadMismatch = (what: string): HttpError =>
  new HttpError(
    400,
    `The file's ${what} doesn't match the upload URL's. Upload the file it was issued for, or request a new upload URL.`,
    "upload_mismatch",
  );

/**
 * The content type and size an upload capability bound, checked before
 * anything is stored.
 */
function checkExpected(
  expect: UploadExpectation | undefined,
  { mime_type, size }: { mime_type: string; size: number },
): void {
  if (expect === undefined) return;
  if (!expect || typeof expect !== "object" || Array.isArray(expect))
    throw new Error("Invalid upload expectation");
  if (expect.content_type !== undefined && expect.content_type !== mime_type)
    throw uploadMismatch("content type");
  if (expect.size !== undefined && expect.size !== size) throw uploadMismatch("size");
}

/**
 * The asset id of `bytes`: the lowercase hex SHA-256 the asset is stored
 * under.
 */
export async function assetIdOf(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

/**
 * Store only validated original bytes, a raster or a Parquet dataset;
 * authorization belongs to the caller. `expect` is an upload capability's binding ({content_type, size}, each
 * optional); bytes that don't match it are refused before storage.
 */
export async function persistPageAsset(
  bucket: AssetR2Bucket,
  {
    pageId,
    bytes,
    contentTypes = [],
    expect,
  }: {
    pageId: string;
    bytes: Uint8Array;
    contentTypes?: Array<string | null | undefined>;
    expect?: UploadExpectation;
  },
): Promise<{ asset: PersistedAsset; duplicate: boolean }> {
  if (!validPageId(pageId)) throw new HttpError(400, "Invalid image reference");
  if (bytes.byteLength > ASSET_MAX_BYTES) throw new HttpError(413, FILE_TOO_LARGE);
  // JSON and CSV have no magic bytes: a declared type says to check them as
  // that type.
  const declaredText = contentTypes
    .map((type) => type?.split(";")[0].trim().toLowerCase())
    .find((type) => type === JSON_MEDIA_TYPE || type === CSV_MEDIA_TYPE);
  const inspected = inspectAsset(bytes, expect?.content_type ?? declaredText);
  const dataset = !(IMAGE_MEDIA_TYPES as readonly string[]).includes(inspected.mime_type);
  if (expect?.source && !dataset)
    throw new HttpError(
      415,
      "Images cannot be named sources; place the image with insert_image",
      "not_a_dataset",
    );
  if (bytes.byteLength > (dataset ? DATASET_MAX_BYTES : IMAGE_MAX_BYTES))
    throw new HttpError(413, dataset ? "Datasets must be 5 MiB or smaller" : IMAGE_TOO_LARGE);
  for (const contentType of contentTypes) {
    const claimed = contentType?.split(";")[0].trim().toLowerCase();
    if (claimed && claimed !== "application/octet-stream" && claimed !== inspected.mime_type)
      throw new HttpError(
        415,
        dataset ? "File bytes do not match Content-Type" : "Image bytes do not match Content-Type",
      );
  }
  checkExpected(expect, { mime_type: inspected.mime_type, size: bytes.byteLength });
  const hash = await assetIdOf(bytes);
  const key = imageAssetKey(pageId, hash);
  let stored = await bucket.head(key),
    duplicate = stored !== null;
  if (!stored) {
    stored = await bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: inspected.mime_type, cacheControl: "private, no-store" },
      customMetadata: {
        page_id: pageId,
        hash,
        ...(!dataset && { width: String(inspected.width), height: String(inspected.height) }),
      },
    });
    if (!stored) {
      duplicate = true;
      stored = await bucket.head(key);
    }
  }
  const confirmed = storedAssetMetadata(stored, pageId, hash);
  if (
    confirmed.size !== bytes.byteLength ||
    confirmed.mime_type !== inspected.mime_type ||
    confirmed.width !== inspected.width ||
    confirmed.height !== inspected.height
  )
    throw new Error("Asset storage did not confirm the immutable object");
  return {
    asset: {
      asset_id: hash,
      url: imageAssetUrl(pageId, hash),
      ...inspected,
      size: bytes.byteLength,
    },
    duplicate,
  };
}

/**
 * The edit_page operation that places a stored asset as the block its type
 * calls for: insert_image for a raster, an insert_node dataframe for a Parquet
 * dataset or CSV. A table follows its named source when the upload created one.
 * insert_image also needs alt text, which only the caller can write.
 */
function assetInsertOperation(
  { asset_id, mime_type }: { asset_id: string; mime_type: string },
  sourceId?: string,
) {
  if ((DATAFRAME_MEDIA_TYPES as readonly string[]).includes(mime_type)) {
    const attrs: { binding?: { source_id: string }; asset_id?: string; media_type?: string } =
      sourceId ? { binding: { source_id: sourceId } } : { asset_id };
    if (mime_type === CSV_MEDIA_TYPE) attrs.media_type = mime_type;
    return { op: "insert_node", type: "dataframe", attrs };
  }
  return (OUTPUT_ASSET_TYPES as readonly string[]).includes(mime_type)
    ? null
    : { op: "insert_image", asset_id };
}

const FILE_TOO_LARGE = "Files must be 5 MiB or smaller";
/**
 * Read an image or dataset body under the shared asset ceiling.
 */
export const readAssetBody = (
  source: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  { signal }: { signal?: AbortSignal } = {},
): Promise<Uint8Array> =>
  readImageBody(source, { signal, maxBytes: ASSET_MAX_BYTES, tooLarge: FILE_TOO_LARGE });

const SERVED_MEDIA_TYPES: readonly string[] = Object.freeze([
  ...IMAGE_MEDIA_TYPES,
  PARQUET_MEDIA_TYPE,
  ...OUTPUT_ASSET_TYPES,
]);

/**
 * An upload capability's binding from the Page host's authorization answer,
 * or undefined for an ordinary credential.
 */
async function grantedExpectation(access: Response): Promise<UploadExpectation | undefined> {
  const body = (await access.json()) as { upload?: unknown } | null;
  return body?.upload && typeof body.upload === "object"
    ? (body.upload as UploadExpectation)
    : undefined;
}

/**
 * After private storage, disclose the asset only if the host still admits
 * the caller. A create conflict leaves the uploaded bytes available to reuse.
 */
export async function uploadReceipt(
  asset: PersistedAsset,
  duplicate: boolean,
  access: Response,
  named: boolean,
  fields: Record<string, unknown> = { ...asset, asset_url: asset.url },
): Promise<Response> {
  if (!access.ok) {
    if (named && [400, 404, 409].includes(access.status)) {
      // Only source admission errors prove the host admitted this caller.
      // Preserve a proxy's non-JSON refusal and all authorization failures.
      const refusal = (await access
        .clone()
        .json()
        .catch(() => null)) as { code?: string; [key: string]: unknown } | null;
      if (
        typeof refusal?.code === "string" &&
        ["invalid_source", "stale_source", "source_not_found"].includes(refusal.code)
      )
        return privateImageResponse(
          Response.json({ ...refusal, asset_id: asset.asset_id }, { status: access.status }),
        );
    }
    return privateImageResponse(access);
  }
  const source = (named ? await access.json() : {}) as {
    source_id?: string;
    [key: string]: unknown;
  };
  return privateImageResponse(
    Response.json(
      { ...fields, ...source, insert: assetInsertOperation(asset, source.source_id) },
      { status: duplicate ? 200 : 201 },
    ),
  );
}

/**
 * authenticate() for the asset route. An upload with no credential at all
 * is most often an agent whose upload header was lost (curl drops an -H
 * value without a colon), so its refusal names the upload tool first. A
 * browser always sends Origin on a POST, so a person whose session cookie
 * lapsed keeps the sign-in message. Other routes keep authenticate()'s own
 * message.
 */
export async function authenticateAssets(request: Request, env: PagesEnv, upload: boolean) {
  try {
    return await authenticate(request, env);
  } catch (error) {
    const err = error as { code?: string; message?: string } | null | undefined;
    if (
      upload &&
      err?.code === "auth_required" &&
      !request.headers.has("authorization") &&
      !request.headers.has("cookie") &&
      !request.headers.has("origin")
    )
      throw new HttpError(
        401,
        `Agents: call create_page_asset_upload for an upload URL and send the headers it returns. ${err.message}`,
        "auth_required",
      );
    throw error;
  }
}

/**
 * The request body of an upload. A capability bound to a size refuses a
 * different Content-Length before reading anything and reads no more than
 * that size; persistPageAsset checks the exact size after.
 */
async function readUploadBody(
  request: Request,
  expect: UploadExpectation | undefined,
): Promise<Uint8Array> {
  const bound = expect?.size;
  if (bound === undefined)
    return readImageBody(request, { maxBytes: ASSET_MAX_BYTES, tooLarge: FILE_TOO_LARGE });
  const length = request.headers.get("content-length");
  if (length !== null && length !== String(bound)) throw uploadMismatch("size");
  try {
    return await readImageBody(request, {
      maxBytes: Math.min(bound, ASSET_MAX_BYTES),
      tooLarge: FILE_TOO_LARGE,
    });
  } catch (error) {
    if ((error as { status?: number } | null | undefined)?.status === 413)
      throw uploadMismatch("size");
    throw error;
  }
}

const COPY_BODY_MAX_BYTES = 1024;

/**
 * The source Page a copy request names: `{"from_page_id": "<page id>"}`.
 */
async function readCopySource(request: Request): Promise<string> {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json")
    throw new HttpError(415, "Send the source Page as JSON", "invalid_arguments");

  let args: unknown;
  try {
    const bytes = await readImageBody(request, {
      maxBytes: COPY_BODY_MAX_BYTES,
      tooLarge: "The copy request is too large",
    });
    args = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) throw error;
    throw new HttpError(400, "The copy request must be JSON", "invalid_arguments");
  }
  const record = (args && typeof args === "object" && !Array.isArray(args) ? args : null) as Record<
    string,
    unknown
  > | null;
  if (
    !record ||
    Object.keys(record).some((key) => key !== "from_page_id") ||
    !validPageId(record.from_page_id)
  )
    throw new HttpError(
      400,
      "A copy takes from_page_id, the Page the dataset is on",
      "invalid_arguments",
    );
  return record.from_page_id as string;
}

/**
 * Copy the dataset `assetId` from `sourceId` onto `pageId`, under the same
 * id: the id is the SHA-256 of the bytes, so the copy is the same asset. The
 * caller has edit access to `pageId` and read access to `sourceId`; nothing
 * here looks at `sourceId`'s storage before that. The bytes go through
 * persistPageAsset, so a copy meets every check and limit an upload does, and
 * a dataset already on `pageId` is the answer without a second write.
 *
 * Refusals carry the codes edit_page's `asset_from` reports
 * (dataset-copies.ts): `dataset_not_found`, `not_a_dataset` and
 * `dataset_too_large`.
 */
export async function copyDatasetAsset(
  bucket: AssetR2Bucket,
  { pageId, assetId, sourceId }: { pageId: string; assetId: string; sourceId: string },
): Promise<{ asset: PersistedAsset; duplicate: boolean }> {
  const source = await bucket.head(imageAssetKey(sourceId, assetId));
  if (!source)
    throw new HttpError(404, "Dataset not found in the source Page", "dataset_not_found");
  if (source.httpMetadata?.contentType !== PARQUET_MEDIA_TYPE)
    throw new HttpError(
      415,
      isDataset(source)
        ? "This asset is not a Parquet dataset. Only Parquet datasets copy."
        : "This asset is an image, not a dataset. Only datasets copy.",
      "not_a_dataset",
    );
  const stored = await bucket.head(imageAssetKey(pageId, assetId));
  if (stored) {
    if (!isDataset(stored)) throw new Error("A stored asset's type disagrees with its id");
    const { asset_url, ...dataset } = storedDatasetMetadata(stored, pageId, assetId);
    return { asset: { ...dataset, url: asset_url }, duplicate: true };
  }
  if (!Number.isSafeInteger(source.size) || source.size > DATASET_MAX_BYTES)
    throw new HttpError(413, "Datasets must be 5 MiB or smaller", "dataset_too_large");
  const object = await bucket.get(imageAssetKey(sourceId, assetId));
  if (!object)
    throw new HttpError(404, "Dataset not found in the source Page", "dataset_not_found");
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  const copied = await persistPageAsset(bucket, {
    pageId,
    bytes,
    contentTypes: [PARQUET_MEDIA_TYPE],
    expect: { content_type: PARQUET_MEDIA_TYPE },
  });
  if (copied.asset.asset_id !== assetId)
    throw new Error("A stored dataset's bytes disagree with its id");
  return copied;
}

/**
 * Copy any admitted named-source asset (Parquet or OUTPUT_ASSET_TYPES) from
 * `sourceId` to `pageId`. Used by edit_page `set_source` with `source_from`.
 */
export async function copySourceAsset(
  bucket: AssetR2Bucket,
  { pageId, assetId, sourceId }: { pageId: string; assetId: string; sourceId: string },
): Promise<{ asset: PersistedAsset; duplicate: boolean }> {
  const source = await bucket.head(imageAssetKey(sourceId, assetId));
  if (!source)
    throw new HttpError(404, "Source asset not found in the upstream Page", "dataset_not_found");
  if (!isDataset(source))
    throw new HttpError(415, "This asset is not a copyable source asset.", "not_a_dataset");
  const contentType = source.httpMetadata?.contentType as string;
  const stored = await bucket.head(imageAssetKey(pageId, assetId));
  if (stored) {
    if (!isDataset(stored))
      throw new HttpError(
        400,
        `This Page already stores the same bytes as ${stored.httpMetadata?.contentType ?? "an image"}`,
        "invalid_source",
      );
    if (stored.httpMetadata?.contentType !== contentType)
      throw new HttpError(
        400,
        `This Page already stores the same bytes as ${stored.httpMetadata?.contentType ?? "another type"}`,
        "invalid_source",
      );
    const { asset_url, ...dataset } = storedDatasetMetadata(stored, pageId, assetId);
    return { asset: { ...dataset, url: asset_url }, duplicate: true };
  }
  if (!Number.isSafeInteger(source.size) || source.size > DATASET_MAX_BYTES)
    throw new HttpError(413, "Source assets must be 5 MiB or smaller", "dataset_too_large");
  const object = await bucket.get(imageAssetKey(sourceId, assetId));
  if (!object)
    throw new HttpError(404, "Source asset not found in the upstream Page", "dataset_not_found");
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  const copied = await persistPageAsset(bucket, {
    pageId,
    bytes,
    contentTypes: [contentType],
    expect: { content_type: contentType },
  });
  if (copied.asset.asset_id !== assetId)
    throw new Error("A stored source asset's bytes disagree with its id");
  return copied;
}

/**
 * The authorize callback is a short Page-DO request; byte transfer stays
 * outside its queue. `identify` checks the caller's credential before any
 * Page is asked; it defaults to authenticate(). An upload capability
 * (asset-uploads.ts) replaces it with the Origin check alone, and its
 * authorize callback carries the capability to the Page host instead.
 *
 * `POST` to an asset's own URL copies a dataset from another Page, named by
 * `from_page_id`. `authorizeSource(sourceId)` asks that Page whether the
 * caller can read it, as a read of its asset would. The destination's edit
 * check comes first and the source's second, and neither Page's storage is
 * touched until both pass: a caller who can't read the source learns only
 * what a read of the source's asset URL would tell them.
 */
export async function handleImageAssets(
  request: Request,
  env: PagesEnv & { PAGES_ASSETS?: AssetR2Bucket },
  {
    pageId,
    assetId,
    authorize,
    authorizeSource,
    identify,
  }: {
    pageId: string;
    assetId?: string;
    authorize: (write: boolean, sourceAssetId?: string) => Promise<Response>;
    authorizeSource?: (sourceId: string) => Promise<Response>;
    identify?: () => unknown;
  },
): Promise<Response> {
  try {
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid image reference");
    if (assetId !== undefined && !validAssetId(assetId))
      throw new HttpError(
        400,
        "An asset id is the 64 lowercase hex characters an upload returned as asset_id",
        "invalid_arguments",
      );
    const upload = assetId === undefined && request.method === "POST";
    const copy = assetId !== undefined && request.method === "POST" && !!authorizeSource;
    if (!upload && !copy && !(assetId && ["GET", "HEAD"].includes(request.method)))
      throw new HttpError(405, assetId ? "Use GET or HEAD" : "Use POST");
    // In particular this does not widen the MCP-only OAuth token audience.
    await (identify ? identify() : authenticateAssets(request, env, upload));
    if (copy) {
      const sourceId = await readCopySource(request);
      const target = await authorize(true);
      if (!target.ok) return privateImageResponse(target);
      const source = await authorizeSource(sourceId);
      if (!source.ok) return privateImageResponse(source);
      const bucket = env.PAGES_ASSETS;
      if (!bucket) throw new HttpError(503, "Image storage is unavailable");
      const { asset, duplicate } = await copyDatasetAsset(bucket, { pageId, assetId, sourceId });
      const current = await authorize(true);
      return await uploadReceipt(asset, duplicate, current, false);
    }
    const access = await authorize(upload);
    if (!access.ok) return privateImageResponse(access);
    const expect = upload ? await grantedExpectation(access) : undefined;
    const bucket = env.PAGES_ASSETS;
    if (!bucket) throw new HttpError(503, "Image storage is unavailable");
    if (upload) {
      const bytes = await readUploadBody(request, expect);
      const { asset, duplicate } = await persistPageAsset(bucket, {
        pageId,
        bytes,
        contentTypes: [request.headers.get("content-type")],
        expect,
      });
      const current = await authorize(true, expect?.source ? asset.asset_id : undefined);
      return await uploadReceipt(asset, duplicate, current, !!expect?.source);
    }
    const key = imageAssetKey(pageId, assetId as string);
    const header = request.method === "GET" ? request.headers.get("Range") : null;

    let range: { offset: number; length: number } | null | undefined;

    let object: AssetR2Object | null;
    if (header !== null) {
      const metadata = await bucket.head(key);
      if (!metadata) throw new HttpError(404, "Asset not found");
      const validator = request.headers.get("If-Range");
      if (validator === null || validator === metadata.httpEtag) {
        range = byteRange(header, metadata.size);
        if (!range)
          return privateImageResponse(
            new Response(null, {
              status: 416,
              headers: { "Content-Range": "bytes */" + metadata.size },
            }),
          );
      }
      object = await bucket.get(key, range ? { range } : undefined);
      if (
        object &&
        range &&
        (object.range?.offset !== range.offset || object.range?.length !== range.length)
      )
        throw Error("Storage did not confirm the requested byte range.");
    } else {
      object = await (request.method === "HEAD" ? bucket.head(key) : bucket.get(key));
    }
    if (!object) throw new HttpError(404, "Asset not found");
    const contentType = object.httpMetadata?.contentType;
    if (typeof contentType !== "string" || !SERVED_MEDIA_TYPES.includes(contentType))
      throw new Error("Invalid stored asset type");
    // A dataset is data for the viewer to fetch, never a document to open:
    // navigating to it downloads the file.
    const disposition = !(IMAGE_MEDIA_TYPES as readonly string[]).includes(contentType)
      ? `attachment; filename="${assetId}.${ASSET_EXTENSIONS[contentType]}"`
      : "inline";
    return servedAssetResponse(
      new Response(request.method === "HEAD" ? null : object.body, {
        status: range ? 206 : 200,
        headers: {
          "Content-Type": [ESM_MEDIA_TYPE, CSS_MEDIA_TYPE].includes(contentType)
            ? "application/octet-stream"
            : contentType,
          "X-Pages-Media-Type": contentType,
          ...(request.method === "HEAD" && { "X-Pages-Asset-Size": String(object.size) }),
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "Accept-Ranges": "bytes",
          ...(range && {
            "Content-Range": `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
          }),
          "Content-Length": String(range?.length ?? object.size),
          "Content-Disposition": disposition,
          ...(object.httpEtag && { ETag: object.httpEtag }),
        },
      }),
    );
  } catch (error) {
    return privateImageResponse(errorResponse(error, "image-assets"));
  }
}
