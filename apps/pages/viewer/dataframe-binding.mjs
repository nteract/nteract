// @ts-check
// The reference stored on a dataframe, shared by the editor and renderer.
import { parseAssetPath } from "../shared/dataset-assets.mjs";
import { imageAssetUrl } from "../shared/image-assets.mjs";

/**
 * @typedef {{ source_id: string; revision?: string }} DataframeSourceBinding
 * @typedef {{ asset_id: string }} DataframeAssetBinding
 * @typedef {DataframeSourceBinding | DataframeAssetBinding} DataframeBinding
 * @typedef {{ src?: unknown; binding?: DataframeBinding | null }} DataframeAttrsLike
 */

/**
 * The asset a dataframe node pins, as a binding: `{ asset_id }` for a node
 * whose `src` is a Page asset path, otherwise null. `dataframe` is the node's
 * read attrs (shared/dataset-assets.mjs readDataframe).
 * @param {DataframeAttrsLike | null | undefined} dataframe
 * @returns {DataframeAssetBinding | null}
 */
export function pinnedBinding(dataframe) {
  const path = parseAssetPath(dataframe?.src);
  return path ? { asset_id: path.assetId } : null;
}

/**
 * The path a table with an asset binding fetches. A node's own pin fetches
 * its stored `src` unchanged, so a `src` on another Page is still refused
 * before any request (sift-dataset.mjs fetchDataset). Only an asset binding
 * that didn't come from `src` names a path on `pageId`.
 * @param {string | undefined} src
 * @param {string} pageId
 * @param {{ asset_id?: unknown } | null | undefined} binding
 * @returns {string | undefined}
 */
export function assetPath(src, pageId, binding) {
  const assetId = binding?.asset_id;
  if (typeof assetId !== "string" || parseAssetPath(src)?.assetId === assetId) return src;
  return imageAssetUrl(pageId, assetId);
}

/** A binding as the drawing code compares it: one source or one asset.
 * @param {{ source_id?: unknown; revision?: unknown; asset_id?: unknown } | null | undefined} binding
 * @returns {string}
 */
export function bindingKey(binding) {
  if (binding && typeof binding.source_id === "string")
    return `source:${binding.source_id}:${binding.revision ?? "follow"}`;
  if (binding && typeof binding.asset_id === "string") return `asset:${binding.asset_id}`;
  return "none";
}

/** The node's stored reference, with the original asset form still supported.
 * @param {DataframeAttrsLike | null | undefined} dataframe
 * @returns {DataframeBinding | null}
 */
export const storedBinding = (dataframe) => dataframe?.binding ?? pinnedBinding(dataframe);
