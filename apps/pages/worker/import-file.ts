/**
 * create_page_asset_upload's file mode: the Worker downloads a file the
 * client attached to the call and stores it as a Page asset, under the same
 * checks as an upload's bytes.
 */
import { HttpError, errorResponse } from "./auth.ts";
import { validPageId } from "./registration.ts";
import {
  uploadReceipt,
  persistPageAsset,
  privateImageResponse,
  readAssetBody,
} from "./image-assets.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type AssetR2Bucket = import("./image-assets.ts").AssetR2Bucket;
export type AttachedFileParam = {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
};

export const FILE_IMPORT_TIMEOUT_MS = 20_000;
const fileFields = new Set(["download_url", "file_id", "mime_type", "file_name"]);
/**
 * The hosts a client's file argument may download from, by exact HTTPS
 * hostname on the default port. Codex Cloud also hands off files from a
 * regional host. The broader *.oaiusercontent.com firewall recommendation
 * includes widget origins, so add individual hosts observed in file handoffs.
 */
const FILE_HOSTS = new Set(["files.oaiusercontent.com", "sdmntpreastus3.oaiusercontent.com"]);

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  // Reject control characters in externally supplied file metadata.
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f]/.test(value);

const fileTransferHelp =
  "If you can read the file bytes, call create_page_asset_upload without file and POST the bytes to upload_url using the returned headers. For an image you can also use Insert image in the Page editor.";

function fileDownloadUrl(file: unknown): URL {
  const record = (file && typeof file === "object" && !Array.isArray(file) ? file : null) as Record<
    string,
    unknown
  > | null;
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
  if (!FILE_HOSTS.has(url.hostname)) {
    const requestId = crypto.randomUUID();
    console.warn({
      event: "unsupported_file_download_host",
      request_id: requestId,
      download_host: url.hostname.slice(0, 253),
    });
    throw new HttpError(
      400,
      `Pages cannot import attachments from this download host (request ${requestId}). ${fileTransferHelp}`,
      "unsupported_file_download_host",
    );
  }
  return url;
}

function cancelBody(response: Response | null | undefined): void {
  void response?.body?.cancel().catch(() => {});
}

async function downloadFile(
  request: Request,
  url: URL,
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new HttpError(504, "File download timed out")),
    FILE_IMPORT_TIMEOUT_MS,
  );
  const cancel = () => controller.abort(new HttpError(408, "File import canceled"));
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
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
 */
export async function handleFileImport(
  request: Request,
  env: PagesEnv & { PAGES_ASSETS?: AssetR2Bucket },
  {
    pageId,
    file,
    source,
    authorize,
  }: {
    pageId: string;
    file: unknown;
    source?: unknown;
    authorize: (
      write: boolean,
      sourceContext?: { source: unknown; file_id: string; asset_id: string },
    ) => Promise<Response>;
  },
): Promise<Response> {
  try {
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
    const url = fileDownloadUrl(file);
    const attached = file as AttachedFileParam;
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
