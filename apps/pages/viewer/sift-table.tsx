// The renderer for Parquet and CSV dataframe nodes (wordgard-dataframes.ts).
// Only a Page that shows one loads this module, so the table code, its
// stylesheet and its WASM stay out of the editor chunk. Sift decodes the
// normalized bytes (normalized-bytes.ts: Parquet, or Arrow IPC for a CSV) in
// the browser; the Worker only stores and serves the bytes.
import { createRoot } from "react-dom/client";
import { EMPTY, Observable, switchMap } from "rxjs";
import type { ColumnSet } from "@nteract/output-frame";
import { SiftTable, loadTableFile, setWasmUrl } from "@nteract/sift";
import { SIFT_CSS, SIFT_WASM_URL } from "pages-sift-assets";
import { PARQUET_MEDIA_TYPE, parseAssetPath } from "../shared/dataset-assets.ts";
import { ROW_ID } from "../shared/table-columns.ts";
import { validTableId } from "../shared/tables.ts";
import { assetPath } from "./dataframe-binding.ts";
import { normalizedBytes } from "./normalized-bytes.ts";
import {
  DATAFRAME_LIMITS,
  applyDataframeHeight,
  applyDataframeWide,
  ensureSiftStyles,
  fetchDataset,
} from "./sift-dataset.ts";
import type { PageSourceStore, SourceVersion } from "./page-source-store.ts";
import { followSource, markDrawnVersion } from "./source-follow.ts";
import { columnsToIpc } from "./table-arrow.ts";

export type DataframeBinding = { source_id?: string; revision?: string; asset_id?: string };
export type MountOptions = {
  src?: string;
  pageId: string;
  binding?: DataframeBinding | null;
  sources?: import("./page-source-store.ts").PageSourceStore | null;
  media_type?: string;
  request?: typeof fetch;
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
  if (binding?.source_id && sources && validTableId(binding.source_id))
    return mountLiveTable(container, root, binding.source_id, sources);
  if (binding?.source_id && sources && validTableId(binding.source_id))
    return mountLiveTable(container, root, binding.source_id, sources);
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

/**
 * Draw a live table (table-source.ts) and follow it. Each version replaces the
 * rows of the one Sift table, so the reader's sort, filters and place stay.
 */
function mountLiveTable(
  container: HTMLElement,
  root: ReturnType<typeof createRoot>,
  tableId: string,
  sources: PageSourceStore,
): { destroy: () => void } {
  type Data = Awaited<ReturnType<typeof loadTableFile>>;
  const show = (sentence: string) => {
    markDrawnVersion(container, null);
    applyDataframeHeight(container, null);
    applyDataframeWide(container, null);
    root.render(<p className="wordgard-dataframe-missing">{sentence}</p>);
  };
  const draw = (columns: ColumnSet, version: SourceVersion) =>
    new Observable<never>((subscriber) => {
      const load = async () => loadTableFile(columnsToIpc(columns, [ROW_ID]), DATAFRAME_LIMITS);
      void load().then(
        (data: Data) => {
          // Sift frees what it is given; one that came too late is freed here.
          if (subscriber.closed) return data.dispose?.();
          markDrawnVersion(container, version);
          applyDataframeHeight(container, data.rowCount);
          applyDataframeWide(container, data.columns);
          root.render(<SiftTable source={{ kind: "table-data", data }} />);
          subscriber.complete();
        },
        () => {
          if (!subscriber.closed) show("This live table couldn't be drawn.");
          subscriber.complete();
        },
      );
    });
  container.dataset.sourceId = tableId;
  const drawing = sources
    .versions([tableId])
    .pipe(
      switchMap((versions) => {
        const version = versions[tableId];
        const columns = version ? sources.columnsOf(version) : undefined;
        if (version && columns) return draw(columns, version);
        show("This live table isn't here, or you can't read it.");
        return EMPTY;
      }),
    )
    .subscribe();
  return {
    destroy() {
      drawing.unsubscribe();
      applyDataframeHeight(container, null);
      applyDataframeWide(container, null);
      root.unmount();
    },
  };
}
