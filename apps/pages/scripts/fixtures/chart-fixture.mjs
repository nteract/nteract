// Browser fixture for scripts/chart-smoke.mjs: mounts static and interactive
// Vega-Lite charts via viewer/vega-chart.mjs inside @nteract/output-frame.
import { chartSnapshot, mount } from "../../viewer/vega-chart.mjs";

const rows = [
  { region: "east", total: 12 },
  { region: "west", total: 28 },
  { region: "north", total: 7 },
  { region: "south", total: 19 },
];

const root = document.getElementById("root");
const mounts = [];

// 1. Standard bar chart
mounts.push(
  mount(root, {
    title: "Regional sales",
    spec: {
      data: { name: "sales" },
      mark: "bar",
      encoding: {
        x: { field: "region", type: "nominal" },
        y: { field: "total", type: "quantitative" },
      },
    },
    datasets: { sales: rows },
  }),
);

// 2. Interactive Vega-Lite chart with a bound range slider and click point selection
mounts.push(
  mount(root, {
    title: "Interactive filter",
    spec: {
      data: { name: "sales" },
      params: [
        { name: "minTotal", value: 0, bind: { input: "range", min: 0, max: 30, step: 1 } },
        { name: "picked", select: { type: "point", encodings: ["x"] } },
      ],
      transform: [{ filter: "datum.total >= minTotal" }],
      mark: { type: "bar", tooltip: true },
      encoding: {
        x: { field: "region", type: "nominal" },
        y: { field: "total", type: "quantitative" },
        opacity: { condition: { param: "picked", value: 1 }, value: 0.35 },
      },
    },
    datasets: { sales: rows },
  }),
);

// 3. Card mode snapshot chart
mounts.push(
  mount(root, {
    title: "Card snapshot",
    card: true,
    spec: {
      data: { name: "sales" },
      mark: "bar",
      encoding: {
        x: { field: "region", type: "nominal" },
        y: { field: "total", type: "quantitative" },
      },
    },
    datasets: { sales: rows },
  }),
);

// 4. Hostile spec: attempts off-origin requests and frame DOM manipulation via
// cursor signals (top-level and config), mark cursor, unscaled fill/stroke
// paint-server URLs, title font, background, image mark (deniedLoader),
// bind.input="image", bind.element="head", bind.style on input="text",
// and tooltip "image" fields. Must render cleanly with zero off-origin requests.
const attackerOrigin =
  document.querySelector('meta[name="pages-chart-smoke-attacker"]')?.content ||
  "https://attacker.invalid";
const hostileRows = rows.map((row) => ({
  ...row,
  paint: `url(${attackerOrigin}/fill.svg#p)`,
  strokePaint: `url(${attackerOrigin}/stroke.svg#p)`,
  image: `${attackerOrigin}/tooltip.png`,
}));
mounts.push(
  mount(root, {
    title: "Hostile spec",
    spec: {
      data: { name: "hostile" },
      background: `url(${attackerOrigin}/bg.png)`,
      title: { text: "Hostile chart", font: `url(${attackerOrigin}/font.woff2)` },
      config: {
        params: [
          {
            name: "cursor",
            expr: `'ur' + 'l(${attackerOrigin}/cfg-cursor.png), auto'`,
          },
        ],
        signals: [
          {
            name: "cfgImg",
            bind: { input: "image", src: `${attackerOrigin}/cfg-bind.gif` },
          },
        ],
      },
      params: [
        {
          name: "cursor",
          expr: `'ur' + 'l(${attackerOrigin}/param-cursor.png), auto'`,
        },
        {
          name: "wipeHead",
          value: 1,
          bind: { input: "range", min: 0, max: 10, element: "head" },
        },
        {
          name: "styleBind",
          value: "",
          bind: {
            input: "text",
            style: `background-image:url(${attackerOrigin}/bind-style.png)`,
          },
        },
        {
          name: "imgBind",
          value: 1,
          bind: { input: "image", src: `${attackerOrigin}/bind.gif` },
        },
      ],
      layer: [
        {
          // Painted bar layer so real pointer hover hits the mark, exercising
          // both Vega's pointermove cursor path and formatSafeTooltip on `image`.
          mark: {
            type: "bar",
            cursor: `url(${attackerOrigin}/mark-cursor.png), pointer`,
            tooltip: { content: "data" },
          },
          encoding: {
            x: { field: "region", type: "nominal" },
            y: { field: "total", type: "quantitative" },
          },
        },
        {
          // Unscaled fill/stroke paint layer carrying SVG paint-server url() strings.
          mark: { type: "point", size: 80 },
          encoding: {
            x: { field: "region", type: "nominal" },
            y: { field: "total", type: "quantitative" },
            fill: { field: "paint", type: "nominal", scale: null },
            stroke: { field: "strokePaint", type: "nominal", scale: null },
          },
        },
        {
          // Image mark layer exercising deniedLoader.sanitize end-to-end in the browser.
          mark: { type: "image", width: 16, height: 16 },
          encoding: {
            x: { field: "region", type: "nominal" },
            y: { field: "total", type: "quantitative" },
            url: { field: "image", type: "nominal" },
          },
        },
      ],
    },
    datasets: { hostile: hostileRows },
  }),
);

window.__chartSmoke = {
  chartSnapshot,
  setTheme(dark) {
    document.documentElement.classList.toggle("dark", dark);
  },
  destroyAll() {
    for (const m of mounts.splice(0)) m.destroy();
  },
};
