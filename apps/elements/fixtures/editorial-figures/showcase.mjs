import { createElement as h, useState, useMemo, Fragment } from "react";
import { createRoot } from "react-dom/client";
import {
  Figure,
  FigureHeader,
  FigureControls,
  FigureKey,
  FigureLegend,
  FigureReadout,
  FigurePlot,
} from "@/components/ui/figure";
import * as Plot from "@observablehq/plot";

const ink = "var(--foreground)",
  grey = "var(--muted-foreground)",
  base = "var(--background)";
const shade = (p) => "color-mix(in srgb, var(--foreground) " + p + "%, var(--background))";
const seriesColors = ["var(--figure-1)", "var(--figure-2)", "var(--figure-3)"];
const accent = "var(--figure-accent)";
// A checkpoint keeps its color when a panel omits a comparison or changes order.
const comparisonColor = (name) => {
  switch (name) {
    case "Base":
      return "var(--figure-muted)";
    case "Original · 24":
      return seriesColors[1];
    case "Hard · 24":
      return "var(--figure-4)";
    default:
      return accent;
  }
};
const fill = "repeating-linear-gradient(-45deg," + shade(32) + " 0 1px," + shade(6) + " 1px 4px)";
const css = `
.study {container-type:inline-size;max-width:744px;margin:auto}
.study .comparison {display:grid;gap:6px;font-size:13px}
.study .row {display:grid;grid-template-columns: minmax(100px,23%) minmax(0,1fr) 56px;gap:10px;align-items:center;line-height:1.2;min-height:23px}
.study .row b {text-align:right;font-size:13px}
.study .track {display:flex;background:${shade(8)};height:17px}
.study .track span {display:grid;place-items:center;font-size:11px;font-weight:600;overflow:hidden;white-space:nowrap}
.study .pools .track span {container-type:inline-size}
.study .track small {font-size:11px;color:inherit}
@container (width < 35px) { .study .track small {display:none} }
.study .pools .row {cursor:crosshair;padding-block:3px}
.study .row[aria-selected=true] {background:var(--muted)}
.study .pools .row:focus-visible,.study .trace:focus-visible{outline:1px solid var(--ring)}
.study .row code {font:12px ui-monospace,monospace}
.study .grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:15px}
.study .grid strong {font-size:13px}
.study .flow {display:flex;gap:12px}
.study .flow div {flex:1;display:grid;gap:5px;border-top:1px solid var(--border);padding-top:9px}
.study .flow span {font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em}
.study .flow small {color:var(--muted-foreground);font-size:12px}
.study .trace {touch-action:pan-y;cursor:crosshair;position:relative}
.study .trace svg {display:block}
.study .read {display:grid;gap:2px 12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));font-size:12px}
.study .read b,.study .row b {white-space:nowrap}
.study .read > span {display:flex;justify-content:space-between;gap:4px}
.study .flags .row {grid-template-columns:minmax(225px,42%) 1fr 40px}
.study .long .row {grid-template-columns:minmax(189px,35%) 1fr 56px}
.study .stats {display:flex;gap:8px;justify-content:space-between;flex-wrap:wrap}
@container (max-width:460px){
 .study .row {grid-template-columns:90px 1fr 52px;gap:6px}
 .study .pools .row,.study .long .row,.study .flags .row {grid-template-columns:1fr 55px;gap:5px}
 .study .pools .row .track {grid-column:1/-1;grid-row:2}
 .study .flow {display:grid;grid-template-columns:1fr 1fr}
 .study .read {grid-template-columns:repeat(auto-fit,minmax(164px,1fr))}
}
`;
function key(text, color = ink, mark = "square") {
  return h(FigureKey, { color, mark, key: text }, text);
}
function bar(color, width, label) {
  return h(
    "span",
    {
      key: color,
      style: { width: width + "%", background: color, color: color === ink ? base : ink },
    },
    label && h("small", null, label),
  );
}
function Bars({ p }) {
  if (p.groups)
    return h(
      Fragment,
      null,
      h(
        "div",
        { className: "grid" },
        ...p.groups.map((name, i) =>
          h(Group, {
            key: name,
            g: { title: name, values: [p.values[i]], labels: p.series, unit: "%", max: 100 },
          }),
        ),
      ),
    );
  return h(
    Fragment,
    null,
    h(FigureLegend, null, p.note),
    h(
      "div",
      { className: "comparison" },
      ...p.rows.map(([name, v]) =>
        h(
          "div",
          { className: "row", key: name },
          h("span", null, name),
          h("div", { className: "track" }, bar(comparisonColor(name), (100 * v) / p.max)),
          h("b", null, v.toFixed(1) + p.unit),
        ),
      ),
      h(
        "div",
        { className: "row" },
        h("span"),
        h(
          "div",
          {
            style: { display: "flex", justifyContent: "space-between", fontSize: 11, color: grey },
          },
          ...[0, p.max / 2, p.max].map((v) => h("span", { key: v }, v + p.unit)),
        ),
      ),
    ),
  );
}
function Pools({ p, d }) {
  const [index, set] = useState(0);
  const flags = d.kind === "flags",
    row = p[index],
    max = Math.max(...p.map((r) => r[1] || 0));
  const pct = (v) => v.toFixed(1) + "%";
  const describe = (r) =>
    flags
      ? r[0] + " · " + r[2] + " blocked · " + (r[1] - r[2]) + " suspicious"
      : r.name +
        " · " +
        pct(r.fail) +
        " failed · " +
        pct(r.mixed) +
        " mixed · " +
        pct(r.pass) +
        " passed";
  return h(
    Fragment,
    null,
    h(
      FigureLegend,
      null,
      ...(flags
        ? [key("Blocked"), key("Suspicious", shade(40))]
        : [key("All failed", grey, "hatched"), key("Mixed"), key("All passed", shade(40))]),
    ),
    h(
      "div",
      {
        role: "listbox",
        "aria-label": d.title,
        className: "comparison pools " + (flags ? "flags" : d.number === 14 ? "long" : ""),
      },
      ...p.map((r, i) =>
        h(
          "div",
          {
            className: "row",
            key: r.name || r[0],
            tabIndex: i === index ? 0 : -1,
            role: "option",
            "aria-label":
              describe(r) + (flags ? " · " + r[1] + " total" : " · mean pass rate " + r.mean),
            "aria-selected": i === index,
            onPointerEnter: () => set(i),
            onClick: (e) => e.currentTarget.focus(),
            onFocus: () => set(i),
            onKeyDown: (e) => {
              const next = {
                ArrowUp: (i + p.length - 1) % p.length,
                ArrowDown: (i + 1) % p.length,
                Home: 0,
                End: p.length - 1,
              }[e.key];
              if (next == null) return;
              e.preventDefault();
              e.currentTarget.parentElement.children[next].focus();
            },
          },
          h("code", null, r.name || r[0]),
          h(
            "div",
            { className: "track" },
            ...(flags
              ? [bar(ink, (r[2] * 100) / max), bar(shade(40), ((r[1] - r[2]) * 100) / max)]
              : [
                  bar(fill, r.fail, Math.round(r.fail) + "%"),
                  bar(ink, r.mixed, Math.round(r.mixed) + "%"),
                  bar(shade(40), r.pass, Math.round(r.pass) + "%"),
                ]),
          ),
          h("b", null, flags ? r[1] : r.mean),
        ),
      ),
    ),
    h(FigureReadout, null, describe(row)),
  );
}
function Hist({ p, d }) {
  const data = p.values.map((y, i) => ({
    x: d.labels[i],
    y,
    edge: i === 0 || i === p.values.length - 1,
  }));
  return h(
    Fragment,
    null,
    h(FigureLegend, null, key("Mixed · " + p.mixed + "%", accent), key("All or none", grey)),
    h(FigurePlot, {
      draw: (w) =>
        Plot.plot({
          width: w,
          height: 183,
          marginTop: 22,
          marginLeft: 5,
          marginRight: 5,
          marginBottom: 24,
          x: { domain: d.labels, label: null, tickSize: 0 },
          y: { axis: null },
          color: { type: "identity" },
          marks: [
            Plot.barY(data, { x: "x", y: "y", fill: (r) => (r.edge ? grey : accent) }),
            Plot.text(data, {
              x: "x",
              y: "y",
              dy: -10,
              text: (r) => r.y + (w < 410 && data.length > 6 ? "" : "%"),
              fontWeight: 600,
            }),
          ],
        }),
    }),
    h(
      FigureReadout,
      null,
      "Mean pass rate " +
        p.mean +
        "%" +
        (p.trained == null ? "" : " · Training set " + p.trained + "%") +
        " · Bar heights show the share of tasks (%)",
    ),
  );
}
function Group({ g }) {
  const data = g.values.flatMap((vals, i) =>
    vals.map((v, j) => ({ v, j, k: i + "-" + j, ci: g.ci?.[2 * i + j] })),
  );
  return h(
    "div",
    null,
    h("strong", null, g.title),
    h(FigurePlot, {
      draw: (w) =>
        Plot.plot({
          width: w,
          height: 195,
          marginLeft: 0,
          marginRight: 0,
          marginTop: 20,
          marginBottom: 30,
          x: { axis: null, padding: 0.22 },
          y: { axis: null, domain: [0, g.max] },
          color: { type: "identity" },
          marks: [
            Plot.ruleY([0], { stroke: grey }),
            Plot.barY(data, {
              x: "k",
              y: "v",
              fill: (r) => (g.labels ? comparisonColor(g.labels[r.j]) : r.j ? accent : grey),
            }),
            ...(g.ci
              ? [
                  Plot.ruleX(data, {
                    x: "k",
                    y1: (r) => r.ci[0],
                    y2: (r) => r.ci[1],
                    stroke: base,
                    strokeWidth: 4,
                  }),
                  Plot.ruleX(data, {
                    x: "k",
                    y1: (r) => r.ci[0],
                    y2: (r) => r.ci[1],
                    stroke: ink,
                    strokeWidth: 1.5,
                  }),
                ]
              : []),
            Plot.text(data, {
              x: "k",
              y: (r) => r.ci?.[1] ?? r.v,
              dy: -10,
              text: (r) => r.v.toFixed(1) + g.unit,
              fontWeight: 600,
            }),
            Plot.text(g.labels ? data : data.filter((r) => r.j === 0), {
              x: "k",
              y: 0,
              dx: g.labels ? 0 : w / 8,
              dy: 16,
              fontSize: w < 260 ? 10 : 12,
              text: (r) =>
                g.labels ? g.labels[r.j] : r.k.startsWith("0") ? "cwe-bench" : "Patch-Eval",
            }),
          ],
        }),
    }),
  );
}
function Lift({ g }) {
  const rows = g.rows.map(([name, v, lo, hi, n]) => ({ name, v, lo, hi, n }));
  const describe = (r) => r.name + " · n = " + r.n + "\n95% CI ≈ " + r.lo + " to " + r.hi + " pp";
  return h(
    "div",
    null,
    h("strong", null, g.title),
    h(FigurePlot, {
      draw: (w) =>
        Plot.plot({
          width: w,
          height: 180,
          marginLeft: 85,
          marginRight: 48,
          marginBottom: 26,
          color: { type: "identity" },
          x: { domain: [-3, 16], ticks: w < 300 ? 3 : 5, label: null, grid: true },
          y: { domain: rows.map((r) => r.name), label: null, tickSize: 0 },
          marks: [
            Plot.ruleX([0], { strokeDasharray: "3 3" }),
            Plot.ruleY(rows, { y: "name", x1: "lo", x2: "hi", strokeWidth: 2 }),
            Plot.dot(rows, {
              ariaLabel: (r) => describe(r) + " · lift " + r.v + " pp",
              y: "name",
              x: "v",
              fill: (r) => (r.lo < 0 ? base : "var(--figure-positive)"),
              stroke: "var(--figure-positive)",
              r: 4,
            }),
            Plot.tip(
              rows,
              Plot.pointerY({
                x: "v",
                y: "name",
                fill: base,
                stroke: ink,
                title: describe,
              }),
            ),
            Plot.text(rows, {
              y: "name",
              x: 16,
              text: (r) => "+" + r.v,
              dx: 9,
              textAnchor: "start",
              fontWeight: 600,
            }),
          ],
        }),
    }),
  );
}
function Trace({ g, d }) {
  const budget = d.budget,
    left = g.max > 999 ? 45 : 38,
    right = budget ? 22 : 14;
  const steps = useMemo(
    () =>
      Array.from(new Set(g.series.flatMap((s) => s.pts.map((pt) => pt[0])))).sort((a, b) => a - b),
    [g],
  );
  const [step, setStep] = useState(
    budget ? 32 : d.number === 15 ? 300 : steps[Math.floor(steps.length / 2)],
  );
  const fmt = (y) =>
    y == null
      ? "—"
      : y >= 1000
        ? (y / 1000).toFixed(1) + "k"
        : Number(y.toFixed(g.max < 1 ? 3 : 1)) + g.unit;
  // Pair each hue with a shape. Dashes distinguish the second set of traces.
  const color = (i) => seriesColors[i % 3];
  const symbol = (i) => ["●", "■", "▲"][i % 3];
  const dashed = (i) => (g.series.length === 2 ? i === 1 : i >= 3);
  const draw = useMemo(
    () => (w) =>
      Plot.plot({
        width: w,
        height: g.title ? 198 : 244,
        marginLeft: left,
        marginRight: right,
        marginTop: 10,
        marginBottom: 30,
        x: {
          label: null,
          ticks: w < 400 ? 4 : 7,
          domain: [0, g.xmax],
          tickFormat: (x) => x + (budget ? "k" : ""),
        },
        y: { label: null, grid: true, ticks: 4, domain: [g.min, g.max], tickFormat: fmt },
        marks: g.series.flatMap((s, i) => {
          const xy = { x: (a) => a[0], y: (a) => a[1] };
          const line = Plot.line(s.pts, {
            ...xy,
            stroke: color(i),
            strokeWidth: 1.6,
            strokeDasharray: dashed(i) ? "7 4" : null,
          });
          if (g.series.length <= 2) return [line];
          // Stagger two markers per trace, including on the five-point series.
          const points = [0.18, 0.64].map(
            (fraction) => s.pts[Math.floor(s.pts.length * (fraction + (i % 3) * 0.1))],
          );
          return [
            line,
            Plot.text(points, {
              ...xy,
              text: () => symbol(i),
              fill: color(i),
              stroke: base,
              strokeWidth: 2,
              fontSize: 10,
            }),
          ];
        }),
      }),
    [g],
  );
  const select = (x) =>
    setStep(steps.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a)));
  const label = (budget ? "Limit " : "Step ") + step + (budget ? "k" : "");
  const readings = g.series.map((s) => {
    const pt = s.pts.find((a) => a[0] === step);
    return [s.name, fmt(pt?.[1])];
  });
  return h(
    "div",
    null,
    g.title && h("strong", null, g.title),
    h(
      "div",
      {
        className: "trace",
        tabIndex: 0,
        role: "slider",
        "aria-label": g.title || d.title,
        "aria-valuemin": steps[0],
        "aria-valuemax": steps.at(-1),
        "aria-valuenow": step,
        "aria-valuetext": label + " · " + readings.map((r) => r.join(" ")).join(" · "),
        onPointerMove: (e) => {
          const b = e.currentTarget.getBoundingClientRect();
          select(((e.clientX - b.left - left) * g.xmax) / (b.width - left - right));
        },
        onPointerDown: (e) => {
          const b = e.currentTarget.getBoundingClientRect();
          select(((e.clientX - b.left - left) * g.xmax) / (b.width - left - right));
        },
        onKeyDown: (e) => {
          const i = steps.indexOf(step),
            prev = steps[i - 1] ?? step,
            next = steps[i + 1] ?? step;
          const x = {
            ArrowLeft: prev,
            ArrowRight: next,
            ArrowUp: next,
            ArrowDown: prev,
            PageUp: steps[Math.min(i + 10, steps.length - 1)],
            PageDown: steps[Math.max(i - 10, 0)],
            Home: steps[0],
            End: steps.at(-1),
          }[e.key];
          if (x != null) {
            e.preventDefault();
            select(x);
          }
        },
      },
      h(FigurePlot, { draw }),
      h(
        "div",
        {
          style: {
            position: "absolute",
            inset: "10px " + right + "px 30px " + left + "px",
            pointerEvents: "none",
          },
        },
        h("div", {
          style: {
            position: "absolute",
            top: 0,
            bottom: 0,
            left: (step / g.xmax) * 100 + "%",
            borderLeft: "1px dashed " + grey,
          },
        }),
      ),
    ),
    h(
      FigureReadout,
      null,
      h("strong", null, label),
      h(
        "span",
        { className: "read" },
        ...readings.map(([name, value], i) =>
          h(
            "span",
            { key: name },
            key(
              g.series.length > 2 ? symbol(i) + " " + name : name,
              color(i),
              dashed(i) ? "dashed" : "line",
            ),
            h("b", null, value),
          ),
        ),
      ),
    ),
  );
}
function Panel({ d, p }) {
  switch (d.kind) {
    case "flow":
      return h(
        "div",
        { className: "flow" },
        ...p.map(([a, b, c], i) =>
          h(
            "div",
            { key: a },
            h("span", null, "0" + (i + 1) + " · " + a),
            h("strong", null, b + (i === 3 ? " ↺" : " →")),
            h("small", null, c),
          ),
        ),
      );
    case "bars":
      return h(Bars, { p });
    case "pool":
    case "flags":
      return h(Pools, { p, d });
    case "hist":
      return h(Hist, { p, d });
    case "trace":
      return h("div", { className: "grid" }, ...p.map((g, i) => h(Trace, { g, d, key: i })));
    case "group":
      return h(
        Fragment,
        null,
        h(
          FigureLegend,
          null,
          key("Base", grey),
          key("LoRA Avg v2", accent),
          "Score bars include 95% intervals",
        ),
        h("div", { className: "grid" }, ...p.map((g) => h(Group, { key: g.title, g }))),
      );
    case "lift":
      return h(
        Fragment,
        null,
        h(
          FigureLegend,
          null,
          key("Excludes zero", "var(--figure-positive)", "dot"),
          "Open circles cross zero · Percentage points",
        ),
        h(
          "div",
          {
            className: "grid",
            style: { gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,300px),1fr))" },
          },
          ...p.map((g) => h(Lift, { key: g.title, g })),
        ),
      );
  }
}
export function Example({ d }) {
  const options = Object.keys(d.panels);
  const [value, select] = useState(options[0]);
  return h(
    "div",
    { className: "study" },
    h("style", null, css),
    h(
      Figure,
      null,
      h(FigureHeader, { title: d.title, meta: d.meta }),
      options.length > 1 &&
        h(FigureControls, { label: d.title, options, value, onValueChange: select }),
      h(Panel, { d, p: d.panels[value], key: value }),
    ),
  );
}
export async function render({ model, el }) {
  const d = await model.get("results").json();
  const root = createRoot(el);
  root.render(h(Example, { d }));
  return () => root.unmount();
}
