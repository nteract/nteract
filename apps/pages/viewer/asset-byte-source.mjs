// @ts-check
import { imageAssetUrl, validAssetId } from "../shared/image-assets.mjs";

/**
 * @typedef {{ asset_id: string; media_type: string }} AssetByteVersion
 * @typedef {{
 *   byteLength: number;
 *   read: (offset: number, length: number, cancel?: AbortSignal) => Promise<Uint8Array>;
 * }} AssetByteSource
 */

// Captures the authorized, immutable asset URL once. Neither it nor the
// caller's cookie crosses the frame boundary.
/**
 * @param {string} pageId
 * @param {AssetByteVersion} version
 * @param {{ signal?: AbortSignal; request?: typeof fetch }} [options]
 * @returns {Promise<AssetByteSource>}
 */
export async function openAssetByteSource(pageId, version, { signal, request = fetch } = {}) {
  if (!validAssetId(version.asset_id)) throw Error("Invalid file asset.");
  const url = imageAssetUrl(pageId, version.asset_id);
  /** @type {RequestInit} */
  const options = { credentials: "same-origin", redirect: "error", signal };
  // A cached streamed GET can answer HEAD without the asset size. Ask the
  // host for metadata while leaving byte reads cacheable.
  const head = await request(url, { ...options, method: "HEAD", cache: "no-store" });
  // A proxy can compress JSON in transit. Content-Length then describes the
  // encoded response (if present), while file offsets address stored bytes.
  const size = head.headers.get("x-pages-asset-size") ?? identityLength(head);
  const byteLength = Number(size);
  if (
    !head.ok ||
    !size ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    head.headers.get("x-pages-media-type") !== version.media_type
  )
    throw Error("Could not open this Page file (" + head.status + ").");
  return {
    byteLength,
    async read(offset, length, cancel) {
      const active = cancel && signal ? AbortSignal.any([signal, cancel]) : (cancel ?? signal);
      active?.throwIfAborted();
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        offset > byteLength - length
      )
        throw Error("Read outside the file.");
      if (!length) return new Uint8Array();
      const end = offset + length - 1;
      const response = await request(url, {
        ...options,
        signal: active,
        headers: { Range: `bytes=${offset}-${end}` },
      });
      const declaredLength = identityLength(response);
      if (
        response.status !== 206 ||
        response.headers.get("content-range") !== `bytes ${offset}-${end}/${byteLength}` ||
        (declaredLength !== null && declaredLength !== String(length))
      ) {
        await response.body?.cancel();
        throw Error(
          "The asset server did not return the requested range (" + response.status + ").",
        );
      }
      const reader = response.body?.getReader();
      if (!reader) throw Error("Incomplete range.");
      const bytes = new Uint8Array(length);
      let copied = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > length - copied) throw Error("Range exceeds requested length.");
          bytes.set(value, copied);
          copied += value.byteLength;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (copied !== length) throw Error("Incomplete range.");
      return bytes;
    },
  };
}

/**
 * @param {Response} response
 * @returns {string | null}
 */
function identityLength(response) {
  const encoding = response.headers.get("content-encoding");
  return !encoding || encoding === "identity" ? response.headers.get("content-length") : null;
}
