// The host's side of a derived source: read each input once, compute every
// result (derive-table.ts) and store it as the Page asset its source names.
//
// Runs in a source write's `prepare` step, after the batch's own assets are
// checked and before the intent is journaled. Storing is content-addressed,
// so an attempt that stops here stores nothing new when it is retried.
//
// An input is only ever a source on the same Page, read from this Page's own
// assets. A derived source therefore holds nothing that a reader of the Page
// couldn't already read. It is not an access boundary inside the Page: a
// reader of the result can also read the input.
import type { ComputedDerivation, PendingDerivation } from "../model/sources-doc.ts";
import { DATASET_MAX_BYTES, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { HttpError } from "./auth.ts";
import { deriveTables, type DerivedResult } from "./derive-table.ts";
import { readBoundedBytes } from "./http-safety.ts";
import { imageAssetKey, persistPageAsset } from "./image-assets.ts";
import { siftTrapped } from "./sift-health.ts";

export type AssetR2Bucket = import("./image-assets.ts").AssetR2Bucket;

/**
 * `pending` with each result, in order. A definition this batch wrote that
 * gives no result is refused with the problem as its message; any other
 * problem is a result, so an input can always be refreshed.
 */
export async function computeDerivations(
  pending: readonly PendingDerivation[],
  { bucket, pageId }: { bucket: AssetR2Bucket | null | undefined; pageId: string },
): Promise<ComputedDerivation[]> {
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");
  const results = new Map<PendingDerivation, DerivedResult>();
  const byAsset = new Map<string, PendingDerivation[]>();
  for (const item of pending) {
    const { from } = item.definition;
    if (!item.input)
      results.set(item, {
        problem: { code: "missing_input", message: `Its input "${from}" was deleted.` },
      });
    else if (item.input.media_type !== PARQUET_MEDIA_TYPE)
      results.set(item, {
        problem: {
          code: "unsupported_input",
          message: `Its input "${from}" is ${item.input.media_type}. A derived source reads Parquet.`,
        },
      });
    else {
      const items = byAsset.get(item.input.asset_id) ?? [];
      byAsset.set(item.input.asset_id, [...items, item]);
    }
  }
  if (byAsset.size) {
    const sift = await import("#sift-wasm");
    // Nothing is known to be wrong with a definition that only needs Sift, so
    // its writer should retry. One that already has a problem is refused with
    // it below. A refreshed input is still written, and its derived sources
    // say why.
    if (siftTrapped(sift) && pending.some((item) => item.defined && !results.has(item)))
      throw new HttpError(503, "This Page can't compute sources right now. Try again later.");
    for (const [assetId, items] of byAsset) {
      const object = await bucket.get(imageAssetKey(pageId, assetId));
      if (!object) throw new HttpError(404, "Dataset not found in this Page", "dataset_not_found");
      const bytes = await readBoundedBytes(object.body, DATASET_MAX_BYTES);
      const computed = deriveTables(
        sift,
        bytes,
        items.map((item) => item.definition),
      );
      items.forEach((item, index) => results.set(item, computed[index]));
    }
  }
  // Refuse before storing any result.
  for (const item of pending) {
    const result = results.get(item);
    if (item.defined && result && "problem" in result)
      throw new HttpError(400, `${item.source_id}: ${result.problem.message}`, "invalid_source");
  }
  const out: ComputedDerivation[] = [];
  for (const item of pending) {
    const result = results.get(item);
    if (!result) throw Error("A derived source was not computed");
    if ("problem" in result) {
      out.push({ ...item, result });
      continue;
    }
    const { asset } = await persistPageAsset(bucket, {
      pageId,
      bytes: result.bytes,
      contentTypes: [PARQUET_MEDIA_TYPE],
      expect: { content_type: PARQUET_MEDIA_TYPE },
    });
    out.push({ ...item, result: { asset_id: asset.asset_id, media_type: PARQUET_MEDIA_TYPE } });
  }
  return out;
}
