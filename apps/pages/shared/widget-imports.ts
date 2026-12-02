// The host's view libraries: the bare names a view's modules import from the
// library catalog every build carries (scripts/library-catalog.mjs).
export const standardImports = Object.freeze([
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "d3",
  "plotly.js",
  "@observablehq/plot",
  "@nteract/sift/parquet",
  "pele",
  "katex",
  "semiotic/network",
  "semiotic/xy",
  "semiotic/ordinal",
]);
/** Built-in Vega-Lite renderer entry carried in the library catalog for
 * vega-lite views inside @nteract/output-frame. */
export const VEGA_CHART_LIBRARY = "@nteract/vega-chart";
export const catalogDigest = /^[a-f0-9]{64}$/;
