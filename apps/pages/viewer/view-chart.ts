// The chart embed entry point: pairs view-embed.ts with the ColumnSet
// Parquet/CSV decoder (module-parquet.ts configures Sift's WASM URL) and the
// @nteract/output-frame Vega-Lite host adapter.
import { checkChartSpec } from "../shared/chart-spec.mjs";
import { parquetColumns } from "./module-parquet.ts";
import { mount as mountChart } from "./vega-chart.ts";
import { mountViewEmbed } from "./view-embed.ts";

/**
 * Mount the view `view$` projects into `container` as an interactive
 * Vega-Lite chart inside `@nteract/output-frame`. Returns `{ destroy }`.
 */
export function mount(
  container: HTMLElement,
  {
    view$,
    sources,
    sourcesAnswer$,
    comments = null,
    card = false,
  }: {
    view$: import("rxjs").Observable<import("./view-store.ts").ViewProjection>;
    sources: import("./page-source-store.ts").PageSourceStore;
    sourcesAnswer$?: import("rxjs").Observable<import("./page-source-store.ts").SourcesAnswerState>;
    comments?: import("./embed-discussion.ts").EmbedComments | null;
    card?: boolean;
  },
): { readonly state: import("./view-draw-machine.ts").ViewDrawState; destroy(): void } {
  return mountViewEmbed(container, {
    view$,
    sources,
    sourcesAnswer$,
    decode: parquetColumns,
    checkChartSpec,
    mount: mountChart,
    comments,
    card,
  });
}
