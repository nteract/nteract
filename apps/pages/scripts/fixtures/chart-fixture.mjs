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

window.__chartSmoke = {
  chartSnapshot,
  setTheme(dark) {
    document.documentElement.classList.toggle("dark", dark);
  },
  destroyAll() {
    for (const m of mounts.splice(0)) m.destroy();
  },
};
