// @ts-check
// The renderer for Parquet and CSV dataframe nodes (wordgard-dataframes.mjs).
// Only a Page that shows one loads this module, so the table code, its
// stylesheet and its WASM stay out of the editor chunk. Sift decodes the
// normalized bytes (normalized-bytes.mjs: Parquet, or Arrow IPC for a CSV) in
// the browser; the Worker only stores and serves the bytes.
import { createRoot } from "react-dom/client";
import { SiftTable, loadTableFile, setWasmUrl } from "@nteract/sift";
import { SIFT_CSS, SIFT_WASM_URL } from "pages-sift-assets";
import { PARQUET_MEDIA_TYPE, parseAssetPath } from "../shared/dataset-assets.mjs";
import { assetPath } from "./dataframe-binding.mjs";
import { normalizedBytes } from "./normalized-bytes.mjs";
import { DATAFRAME_LIMITS, ensureSiftStyles, fetchDataset } from "./sift-dataset.mjs";
import { followSource, markDrawnVersion } from "./source-follow.mjs";

/**
 * @typedef {{ source_id?: string; revision?: string; asset_id?: string }} DataframeBinding
 * @typedef {{
 *   src?: string;
 *   pageId: string;
 *   binding?: DataframeBinding | null;
 *   sources?: import("./page-source-store.mjs").PageSourceStore | null;
 *   media_type?: string;
 * }} MountOptions
 */

setWasmUrl(SIFT_WASM_URL);

/** What a followed table says when the Page holds no such source. */
export const SOURCE_MISSING = "This table's source isn't on this Page.";

/**
 * Mount a Sift table for a dataframe into `container`. `pageId` is the Page
 * being shown; an asset on another Page is refused. Filters, sorting and
 * column changes stay local to this reader. Returns `{ destroy }`, which
 * cancels a pending download and unmounts the table.
 *
 * `binding` (dataframe-binding.mjs) says what the table draws: `{ asset_id }`
 * draws that asset (the node's own pin fetches its `src` unchanged), and `{ source_id }` with the Page's `sources` store
 * follows the source: each new version replaces the table, and the
 * container's `data-source-id`, `data-asset-id` and `data-source-revision`
 * say which version it drew. Without a usable binding it draws `src`.
 * @param {HTMLElement} container
 * @param {MountOptions} options
 * @returns {{ destroy: () => void }}
 */
export function mount(
  container,
  { src, pageId, binding, sources, media_type = PARQUET_MEDIA_TYPE },
) {
  ensureSiftStyles(container.ownerDocument, SIFT_CSS);
  const root = createRoot(container);
  if (binding?.source_id && !sources) {
    root.render(
      <p className="wordgard-dataframe-missing">{`Source "${binding.source_id}" is unavailable.`}</p>,
    );
    return { destroy: () => root.unmount() };
  }
  if (binding?.source_id && sources) {
    const sourceBinding = { source_id: binding.source_id, revision: binding.revision };
    container.dataset.sourceId = sourceBinding.source_id;
    const follow = followSource({
      binding: sourceBinding,
      sources,
      loadTableFile,
      onDrawn: (version) => markDrawnVersion(container, version),
      render: (key, load) => {
        if (!load) {
          markDrawnVersion(container, null);
          root.render(
            <p className="wordgard-dataframe-missing">{`Source "${sourceBinding.source_id}"${sourceBinding.revision ? ` at revision ${sourceBinding.revision}` : ""} is unavailable.`}</p>,
          );
          return;
        }
        // Sift frees the table a load returns when this keyed table unmounts.
        const tableLoad = /** @type {() => Promise<Awaited<ReturnType<typeof loadTableFile>>>} */ (
          load
        );
        root.render(<SiftTable key={key} source={{ kind: "loader", load: tableLoad }} />);
      },
    });
    return {
      destroy() {
        follow.destroy();
        root.unmount();
      },
    };
  }
  const controller = new AbortController();
  const asset = assetPath(src, pageId, binding);
  const version = { media_type, asset_id: parseAssetPath(asset)?.assetId };
  /** @type {{ kind: "loader"; load: () => Promise<Awaited<ReturnType<typeof loadTableFile>>> }} */
  const source = {
    kind: "loader",
    load: async () =>
      loadTableFile(
        await normalizedBytes(
          version,
          await fetchDataset(asset, { pageId, signal: controller.signal, mediaType: media_type }),
          DATAFRAME_LIMITS,
        ),
        DATAFRAME_LIMITS,
      ),
  };
  root.render(<SiftTable source={source} />);
  return {
    destroy() {
      controller.abort();
      root.unmount();
    },
  };
}
