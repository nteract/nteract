// @ts-check
// The chart embed entry point: pairs view-embed.mjs with the ColumnSet
// Parquet/CSV decoder (module-parquet.mjs configures Sift's WASM URL) and the
// @nteract/output-frame Vega-Lite host adapter.
import { checkChartSpec } from "../shared/chart-spec.mjs";
import { parquetColumns } from "./module-parquet.mjs";
import { mount as mountChart } from "./vega-chart.mjs";
import { mountViewEmbed } from "./view-embed.mjs";

/**
 * Mount the view `view$` projects into `container` as an interactive
 * Vega-Lite chart inside `@nteract/output-frame`. Returns `{ destroy }`.
 * @param {HTMLElement} container
 * @param {{
 *   view$: import("rxjs").Observable<import("./view-store.mjs").ViewProjection>;
 *   sources: import("./page-source-store.mjs").PageSourceStore;
 *   sourcesAnswer$?: import("rxjs").Observable<import("./page-source-store.mjs").SourcesAnswerState>;
 *   comments?: import("./embed-discussion.mjs").EmbedComments | null;
 *   card?: boolean;
 * }} options
 * @returns {{ readonly state: import("./view-draw-machine.mjs").ViewDrawState; destroy(): void }}
 */
export function mount(
  container,
  { view$, sources, sourcesAnswer$, comments = null, card = false },
) {
  const chartMount = /** @type {import("./view-embed.mjs").MountViewEmbedOptions["mount"]} */ (
    /** @type {unknown} */ (mountChart)
  );
  return mountViewEmbed(container, {
    view$,
    sources,
    sourcesAnswer$,
    decode: parquetColumns,
    checkChartSpec,
    mount: chartMount,
    comments,
    card,
  });
}
