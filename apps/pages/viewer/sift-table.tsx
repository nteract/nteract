// The renderer for Parquet and CSV dataframe nodes (wordgard-dataframes.ts).
// Only a Page that shows one loads this module, so the table code, its
// stylesheet and its WASM stay out of the editor chunk. Sift decodes the
// normalized bytes (normalized-bytes.ts: Parquet, or Arrow IPC for a CSV) in
// the browser; the Worker only stores and serves the bytes.
import { createRoot } from "react-dom/client";
import { SiftTable, loadTableFile, setWasmUrl } from "@nteract/sift";
import { SIFT_CSS, SIFT_WASM_URL } from "pages-sift-assets";
import { PARQUET_MEDIA_TYPE, parseAssetPath } from "../shared/dataset-assets.ts";
import { assetPath } from "./dataframe-binding.ts";
import { normalizedBytes } from "./normalized-bytes.ts";
import {
  DATAFRAME_LIMITS,
  applyDataframeHeight,
  applyDataframeWide,
  ensureSiftStyles,
  fetchDataset,
} from "./sift-dataset.ts";
import { followSource, markDrawnVersion } from "./source-follow.ts";

// The editable grid shares this chunk. The build's _headers file has a rule per
// lazy chunk and no room for another.
export { mountKeyed } from "./keyed-grid.tsx";

export type DataframeBinding = { source_id?: string; revision?: string; asset_id?: string };
export type MountOptions = {
  src?: string;
  pageId: string;
  binding?: DataframeBinding | null;
  sources?: import("./page-source-store.ts").PageSourceStore | null;
  media_type?: string;
  request?: typeof fetch;
  rows?: import("./wordgard-dataframes.ts").RowWriter | null;
};

setWasmUrl(SIFT_WASM_URL);

/** What a followed table says when the Page holds no such source. */
export const SOURCE_MISSING = "This table's source isn't on this Page.";

/**
 * Mount a Sift table for a dataframe into `container`. `pageId` is the Page
 * being shown; an asset on another Page is refused. Filters, sorting and
 * column changes stay local to this reader. Returns `{ destroy }`, which
 * cancels a pending download and unmounts the table.
 *
 * `binding` (dataframe-binding.ts) says what the table draws: `{ asset_id }`
 * draws that asset (the node's own pin fetches its `src` unchanged), and `{ source_id }` with the Page's `sources` store
 * follows the source: each new version replaces the table, and the
 * container's `data-source-id`, `data-asset-id` and `data-source-revision`
 * say which version it drew. Without a usable binding it draws `src`; a
 * pinned Page asset sets `data-asset-id`.
 * `request` reads a pinned asset's bytes (sift-dataset.ts `fetchDataset`);
 * by default, the global `fetch`.
 */
export function mount(
  container: HTMLElement,
  { src, pageId, binding, sources, media_type = PARQUET_MEDIA_TYPE, request }: MountOptions,
): { destroy: () => void } {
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
          applyDataframeHeight(container, null);
          applyDataframeWide(container, null);
          root.render(
            <p className="wordgard-dataframe-missing">{`Source "${sourceBinding.source_id}"${sourceBinding.revision ? ` at revision ${sourceBinding.revision}` : ""} is unavailable.`}</p>,
          );
          return;
        }
        // Sift frees the table a load returns when this keyed table unmounts.
        const loadSource = load as () => Promise<Awaited<ReturnType<typeof loadTableFile>>>;
        const tableLoad = async () => {
          try {
            const table = await loadSource();
            applyDataframeHeight(container, table.rowCount);
            applyDataframeWide(container, table.columns);
            return table;
          } catch (error) {
            if ((error as { name?: string } | null)?.name !== "AbortError") {
              applyDataframeHeight(container, null);
              applyDataframeWide(container, null);
            }
            throw error;
          }
        };
        root.render(<SiftTable key={key} source={{ kind: "loader", load: tableLoad }} />);
      },
    });
    return {
      destroy() {
        follow.destroy();
        applyDataframeHeight(container, null);
        applyDataframeWide(container, null);
        root.unmount();
      },
    };
  }
  const controller = new AbortController();
  const asset = assetPath(src, pageId, binding);
  const version = { media_type, asset_id: parseAssetPath(asset)?.assetId };
  if (version.asset_id) container.dataset.assetId = version.asset_id;

  const source: { kind: "loader"; load: () => Promise<Awaited<ReturnType<typeof loadTableFile>>> } =
    {
      kind: "loader",
      load: async () => {
        const table = await loadTableFile(
          await normalizedBytes(
            version,
            await fetchDataset(asset, {
              pageId,
              signal: controller.signal,
              mediaType: media_type,
              ...(request && { request }),
            }),
            DATAFRAME_LIMITS,
          ),
          DATAFRAME_LIMITS,
        );
        if (controller.signal.aborted) {
          table.dispose?.();
          throw new DOMException("Dataset load stopped", "AbortError");
        }
        applyDataframeHeight(container, table.rowCount);
        applyDataframeWide(container, table.columns);
        return table;
      },
    };
  root.render(<SiftTable source={source} />);
  return {
    destroy() {
      controller.abort();
      applyDataframeHeight(container, null);
      applyDataframeWide(container, null);
      root.unmount();
    },
  };
}
