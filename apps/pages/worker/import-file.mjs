// @ts-check
/**
 * create_page_asset_upload's file mode: the Worker downloads a file the
 * client attached to the call and stores it as a Page asset, under the same
 * checks as an upload's bytes.
 */
import { HttpError, errorResponse } from "./auth.mjs";
import { validPageId } from "./registration.mjs";
import {
  uploadReceipt,
  persistPageAsset,
  privateImageResponse,
  readAssetBody,
} from "./image-assets.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("./image-assets.mjs").AssetR2Bucket} AssetR2Bucket
 * @typedef {{
 *   download_url: string;
 *   file_id: string;
 *   mime_type?: string;
 *   file_name?: string;
 * }} AttachedFileParam
 */

export const FILE_IMPORT_TIMEOUT_MS = 20_000;
const fileFields = new Set(["download_url", "file_id", "mime_type", "file_name"]);
/**
 * The hosts a client's file argument may download from, by exact HTTPS
 * hostname on the default port. ChatGPT's file handoff (openai/fileParams)
 * serves from files.oaiusercontent.com. Another client's handoff adds its own
 * host here, after its URLs are checked to be short-lived and per-file.
 */
const FILE_HOSTS = new Set(["files.oaiusercontent.com"]);
/**
 * @param {unknown} value
 * @param {number} max
 * @returns {value is string}
 */
const boundedText = (value, max) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  // Reject control characters in externally supplied file metadata.
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f]/.test(value);

const fileTransferHelp =
  "If you can read the file bytes, call create_page_asset_upload without file and POST the bytes to upload_url using the returned headers. For an image you can also use Insert image in the Page editor.";

/**
 * @param {unknown} file
 * @returns {URL}
 */
function fileDownloadUrl(file) {
  const record = /** @type {Record<string, unknown> | null} */ (
    file && typeof file === "object" && !Array.isArray(file) ? file : null
  );
  if (
    !record ||
    Object.keys(record).some((key) => !fileFields.has(key)) ||
    !boundedText(record.download_url, 8192) ||
    !boundedText(record.file_id, 256) ||
    (record.mime_type !== undefined && !boundedText(record.mime_type, 127)) ||
    (record.file_name !== undefined && !boundedText(record.file_name, 512))
  )
    throw new HttpError(
      400,
      `file takes the download_url and file_id your client supplied. ${fileTransferHelp}`,
    );
  let url;
  try {
    url = new URL(record.download_url);
  } catch {
    throw new HttpError(
      400,
      `Invalid file download URL. ${fileTransferHelp}`,
      "invalid_file_download_url",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    url.hash ||
    /[\\#\s]/.test(record.download_url)
  )
    throw new HttpError(
      400,
      `The attachment needs a direct HTTPS file URL on the default port. ${fileTransferHelp}`,
      "invalid_file_download_url",
    );
  if (!FILE_HOSTS.has(url.hostname))
    throw new HttpError(
      400,
      `Pages cannot import attachments from this download host. ${fileTransferHelp}`,
      "unsupported_file_download_host",
    );
  return url;
}

/**
 * @param {Response | null | undefined} response
 * @returns {void}
 */
function cancelBody(response) {
  void response?.body?.cancel().catch(() => {});
}

/**
 * @param {Request} request
 * @param {URL} url
 * @returns {Promise<{ bytes: Uint8Array; contentType: string | null }>}
 */
async function downloadFile(request, url) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new HttpError(504, "File download timed out")),
    FILE_IMPORT_TIMEOUT_MS,
  );
  const cancel = () => controller.abort(new HttpError(408, "File import canceled"));
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  /** @type {(() => void) | undefined} */
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([
      (async () => {
        // Never forward the caller's cookie, OAuth token, or provider headers.
        const response = await fetch(url.href, {
          method: "GET",
          // Cloudflare Workers refuses `redirect: "error"`. A manual redirect
          // comes back as its 3xx response, refused below.
          redirect: "manual",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
          headers: {
            Accept:
              "image/png, image/jpeg, image/webp, application/vnd.apache.parquet, application/json, text/csv, application/octet-stream",
          },
        });
        if (controller.signal.aborted) {
          cancelBody(response);
          controller.signal.throwIfAborted();
        }
        if (response.redirected || (response.status >= 300 && response.status < 400)) {
          cancelBody(response);
          throw new HttpError(400, "File download redirects are not supported");
        }
        if (!response.ok) {
          cancelBody(response);
          throw new HttpError(502, "File could not be downloaded");
        }
        const bytes = await readAssetBody(response, { signal: controller.signal });
        return { bytes, contentType: response.headers.get("content-type") };
      })(),
      aborted,
    ]);
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof HttpError) throw error;
    // Fetch/stream exceptions can contain signed URLs. Keep them out of logs/results.
    throw new HttpError(502, "File could not be downloaded");
  } finally {
    clearTimeout(timeout);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    request.signal.removeEventListener("abort", cancel);
  }
}

/**
 * Called only by authenticated tool dispatch. The callback rechecks grant and Page write access.
 * @param {Request} request
 * @param {PagesEnv & { PAGES_ASSETS?: AssetR2Bucket }} env
 * @param {{
 *   pageId: string;
 *   file: unknown;
 *   source?: unknown;
 *   authorize: (write: boolean, sourceContext?: { source: unknown; file_id: string; asset_id: string }) => Promise<Response>;
 * }} options
 * @returns {Promise<Response>}
 */
export async function handleFileImport(request, env, { pageId, file, source, authorize }) {
  try {
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
    const url = fileDownloadUrl(file);
    const attached = /** @type {AttachedFileParam} */ (file);
    const access = await authorize(true);
    if (!access.ok) return privateImageResponse(access);
    if (!env.PAGES_ASSETS) throw new HttpError(503, "Image storage is unavailable");
    const { bytes, contentType } = await downloadFile(request, url);
    // An image or a Parquet dataset, as an upload admits.
    const { asset, duplicate } = await persistPageAsset(env.PAGES_ASSETS, {
      pageId,
      bytes,
      contentTypes: [contentType, attached.mime_type],
      expect: { source },
    });
    const current = await authorize(
      true,
      source ? { source, file_id: attached.file_id, asset_id: asset.asset_id } : undefined,
    );
    const { url: asset_url, ...metadata } = asset;
    return await uploadReceipt(asset, duplicate, current, !!source, {
      page_id: pageId,
      ...metadata,
      asset_url,
    });
  } catch (error) {
    return privateImageResponse(errorResponse(error, "import-page-file"));
  }
}
