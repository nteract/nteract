import { viewComponents } from "../shared/widget-imports.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import worker from "../worker/index.ts";
import { CHECK_VIEW_PATH } from "../agent-check-view.ts";
import { parquetFixture } from "./parquet-fixture.mjs";

const execFileAsync = promisify(execFile);
const origin = "https://pages.example";
const env = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  get DB() {
    throw Error("Public check-view route must not touch account storage");
  },
  get ASSETS() {
    throw Error("Public check-view route must not fall through to the app shell");
  },
};

async function fetchServedScript() {
  const response = await worker.fetch(new Request(origin + CHECK_VIEW_PATH), env);
  assert.equal(response.status, 200);
  return response.text();
}

async function runChecker(scriptPath, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? String(error),
    };
  }
}

test("/llms/check-view.mjs is served publicly with JS headers and HEAD/405 semantics", async () => {
  const res = await worker.fetch(new Request(origin + CHECK_VIEW_PATH), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.equal(
    res.headers.get("link"),
    `</llms/check-view.mjs>; rel="self"; type="text/javascript", </llms.txt>; rel="index"; type="text/plain"`,
  );
  const body = await res.text();
  assert.ok(body.startsWith("#!/usr/bin/env node\n"));

  const head = await worker.fetch(new Request(origin + CHECK_VIEW_PATH, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("content-type"), "text/javascript; charset=utf-8");

  const post = await worker.fetch(
    new Request(origin + CHECK_VIEW_PATH, { method: "POST", body: "ignored" }),
    env,
  );
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("served check-view.mjs runs a complete module view with data, imports, canvas, rAF, theme switch, and cleanup", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  writeFileSync(path.join(dir, "rows.csv"), "name,count,active\nalpha,10,true\nbeta,20,false\n");
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ title: "Demo" }));
  writeFileSync(path.join(dir, "pixels.bin"), Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]));
  writeFileSync(path.join(dir, "table.parquet"), Buffer.from("PAR1abcdPAR1"));
  writeFileSync(
    path.join(dir, "helper.js"),
    `import meta from "data/meta";
     export async function readTitle() { return (await meta.json()).title; }`,
  );
  writeFileSync(
    path.join(dir, "entry.js"),
    `import { readTitle } from "my-helper";
     import * as Plot from "@observablehq/plot";
     import { Compass, LucideProvider } from "lucide-react";
     import { TabsTrigger } from "@/components/ui/tabs";
     import { Button } from "@/components/ui/button";
     import { SankeyDiagram } from "semiotic/network";
     import { BoxPlot } from "semiotic/ordinal";
     export async function render({ model, el, signal, host }) {
       if (Compass({}) !== null || TabsTrigger({ children: "tab" }) !== "tab" || Button({ children: "button" }) !== "button") throw Error("Unexpected control stub");
       if (LucideProvider({ children: "icon" }) !== "icon" || Button() !== null) throw Error("Unexpected component children");
       const title = await readTitle();
       const rows = await model.get("rows").csv({ typed: true });
       if (rows.length !== 2 || rows[0].count !== 10 || rows[0].active !== true)
         throw new Error("Unexpected CSV parse: " + JSON.stringify(rows));
       if (rows.columns.join(",") !== "name,count,active")
         throw new Error("Missing CSV columns");
       const slice = await model.get("pixels").slice(0, 4).arrayBuffer();
       if (slice.byteLength !== 4) throw new Error("Bad slice size");
       const pq = await model.get("pq").parquet();
       if (typeof pq.toArray !== "function") throw new Error("Bad parquet table");
       const root = document.createElement("div");
       root.innerHTML = '<div class="wrap"><h2 data-role="title"></h2><canvas width="16" height="16"></canvas></div>';
       root.querySelector('[data-role="title"]').textContent = title;
       const ctx = root.querySelector("canvas").getContext("2d");
       const img = ctx.createImageData(2, 1);
       ctx.putImageData(img, 0, 0);
       Plot.plot({ marks: [] });
       const { LineChart } = await import("semiotic/xy");
       if (!SankeyDiagram || !BoxPlot || !LineChart) throw new Error("Missing chart export");
       el.replaceChildren(root);
       let themes = [host.getContext().theme];
       const unsub = host.onContextChange((next) => themes.push(next.theme));
       let raf = requestAnimationFrame(() => {
         if (signal.aborted) return;
         raf = requestAnimationFrame(() => {});
       });
       const onResize = () => {};
       window.addEventListener("resize", onResize);
       return () => {
         unsub();
         cancelAnimationFrame(raf);
         window.removeEventListener("resize", onResize);
         if (themes.length < 2) throw new Error("Theme switch never fired");
       };
     }`,
  );

  const res = await runChecker(checker, [
    path.join(dir, "entry.js"),
    "--data",
    `rows=${path.join(dir, "rows.csv")}`,
    "--data",
    `meta=${path.join(dir, "meta.json")}`,
    "--data",
    `pixels=${path.join(dir, "pixels.bin")}`,
    "--data",
    `pq=${path.join(dir, "table.parquet")}`,
    "--import",
    `my-helper=${path.join(dir, "helper.js")}`,
    "--json",
  ]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.framesStepped, 1);
  assert.equal(report.themeSwitched, true);
  assert.equal(report.cleanedUp, true);
  assert.deepEqual(report.warnings, []);
});

test("check-view.mjs catches ReferenceError, broken DOM selector, bad imports, CSP violations, and bad file options", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  writeFileSync(path.join(dir, "rows.csv"), "a,b\n1,2\n");

  // 1. ReferenceError inside render (e.g. typo syncUI vs syncHUD)
  const undefFile = path.join(dir, "undef.js");
  writeFileSync(undefFile, `export function render({ el }) { el.textContent = "hi"; syncUI(); }`);
  const r1 = await runChecker(checker, [undefFile]);
  assert.equal(r1.code, 1);
  assert.match(r1.stderr, /syncUI is not defined/);

  // 2. Broken DOM selector returning null
  const nullDom = path.join(dir, "null-dom.js");
  writeFileSync(
    nullDom,
    `export function render({ el }) {
       const root = document.createElement("div");
       root.innerHTML = '<button data-act="play">Play</button>';
       el.append(root);
       root.querySelector('[data-act="typo"]').addEventListener("click", () => {});
     }`,
  );
  const r2 = await runChecker(checker, [nullDom]);
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /Cannot read properties of null/);

  // 3. Disallowed relative import and unmapped subpath
  const badImport = path.join(dir, "bad-import.js");
  writeFileSync(
    badImport,
    `import x from "./sibling.js";\nimport y from "d3/array";\nexport function render({ el }) { el.textContent = x + y; }`,
  );
  const r3 = await runChecker(checker, [badImport]);
  assert.equal(r3.code, 1);
  assert.match(r3.stderr, /\.\/sibling\.js/);
  assert.match(r3.stderr, /d3\/array/);

  // 4. CSP-blocked eval() and fetch("data:...")
  const evalFile = path.join(dir, "eval.js");
  writeFileSync(evalFile, `export function render({ el }) { el.textContent = eval("1+1"); }`);
  const r4 = await runChecker(checker, [evalFile]);
  assert.equal(r4.code, 1);
  assert.match(r4.stderr, /CSP violation/);

  const fetchData = path.join(dir, "fetch-data.js");
  writeFileSync(
    fetchData,
    `export async function render({ el }) { await fetch("data:text/plain,hi"); el.textContent = "ok"; }`,
  );
  const r5 = await runChecker(checker, [fetchData]);
  assert.equal(r5.code, 1);
  assert.match(r5.stderr, /Pages CSP blocks fetch/);

  // 5. Invalid csv({ typed: false }) option matching output-frame/file-object.mjs
  const badCsv = path.join(dir, "bad-csv.js");
  writeFileSync(
    badCsv,
    `export async function render({ model, el }) { await model.get("rows").csv({ typed: false }); el.textContent = "ok"; }`,
  );
  const r6 = await runChecker(checker, [badCsv, "--data", `rows=${path.join(dir, "rows.csv")}`]);
  assert.equal(r6.code, 1);
  assert.match(r6.stderr, /typed option must be true/);

  // 6. Missing render / default export
  const noExport = path.join(dir, "no-export.js");
  writeFileSync(noExport, `function render({ el }) { el.textContent = "oops"; }`);
  const r7 = await runChecker(checker, [noExport]);
  assert.equal(r7.code, 1);
  assert.match(r7.stderr, /Export render/);
});

test("check-view.mjs warns on leaked rAF/listeners and binds --bytes as a DataView", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-warn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());

  const leaky = path.join(dir, "leaky.js");
  writeFileSync(
    leaky,
    `export function render({ el }) {
       el.textContent = "running";
       window.addEventListener("keydown", () => {});
       requestAnimationFrame(function tick() { requestAnimationFrame(tick); });
     }`,
  );
  const rLeak = await runChecker(checker, [leaky, "--json"]);
  assert.equal(rLeak.code, 0, rLeak.stderr);
  const leakReport = JSON.parse(rLeak.stdout);
  assert.ok(leakReport.warnings.some((w) => /requestAnimationFrame/.test(w)));
  assert.ok(leakReport.warnings.some((w) => /window event listener/.test(w)));

  const widget = path.join(dir, "counter.js");
  writeFileSync(path.join(dir, "clip.wav"), Buffer.from("RIFF1234"));
  writeFileSync(
    widget,
    `export default {
       render({ model, el, signal }) {
         const btn = document.createElement("button");
         const bytes = model.get("clip");
         if (!(bytes instanceof DataView) || bytes.byteLength !== 8)
           throw new Error("Expected DataView buffer");
         const update = () => { btn.textContent = "Count: " + model.get("count"); };
         model.on("change:count", update);
         btn.addEventListener("click", () => { model.set("count", model.get("count") + 1); model.save_changes(); }, { signal });
         update();
         btn.click();
         model.send({ type: "ignored" });
         model.send({ type: "ignored" });
         if (btn.textContent !== "Count: 1") throw new Error("Model update failed");
         el.append(btn);
         return () => { model.off("change:count", update); btn.remove(); };
       }
     };`,
  );
  const rWidget = await runChecker(checker, [
    widget,
    "--state",
    '{"count":0}',
    "--bytes",
    `clip=${path.join(dir, "clip.wav")}`,
    "--json",
  ]);
  assert.equal(rWidget.code, 0, rWidget.stderr + rWidget.stdout);
  assert.equal(JSON.parse(rWidget.stdout).ok, true);
  assert.equal(rWidget.stderr.match(/model\.send\(\) has no backend/g)?.length, 1);
});

test("check-view.mjs offline stubs cover Plot and d3 named exports and DOM-backed d3 select/dropdowns", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-stubs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  const res = await worker.fetch(new Request(origin + CHECK_VIEW_PATH), env);
  writeFileSync(checker, await res.text());

  const plotEntry = path.join(dir, "plot-exports.js");
  writeFileSync(
    plotEntry,
    `import {
       plot, lineY, lineX, dotY, dotX, stackX, stackY, normalizeY,
       dodgeY, dodgeX, linearRegressionY, tickX, tickY, link, arrow, auto
     } from "@observablehq/plot";
     export function render({ el }) {
       const fig = plot({
         marks: [
           lineY([], {}), lineX([], {}), dotY([], {}), dotX([], {}),
           stackX({}), stackY({}), normalizeY({}), dodgeY({}), dodgeX({}),
           linearRegressionY([], {}), tickX([], {}), tickY([], {}),
           link([], {}), arrow([], {}), auto([], {}),
         ],
       });
       el.append(fig);
     }`,
  );
  const rPlot = await runChecker(checker, [plotEntry, "--json"]);
  assert.equal(rPlot.code, 0, rPlot.stderr + rPlot.stdout);
  const plotReport = JSON.parse(rPlot.stdout);
  assert.equal(plotReport.ok, true, JSON.stringify(plotReport));
  assert.deepEqual(plotReport.warnings, []);

  const d3Entry = path.join(dir, "d3-dropdown.js");
  writeFileSync(
    d3Entry,
    `import * as d3 from "d3";
     import {
       create, stack, stackOrderNone, stackOffsetNone, scaleSequential,
       scaleDiverging, range, ticks, ascending, descending, bisector,
       flatGroup, transition, color, rgb
     } from "d3";
     export function render({ el }) {
       const presets = {
         q1: [{ k: "a", v: 10 }, { k: "b", v: 20 }],
         q2: [{ k: "a", v: 30 }, { k: "b", v: 40 }],
       };
       const select = d3.select(el).append("select");
       select.selectAll("option")
         .data(Object.keys(presets))
         .join("option")
         .attr("value", (d) => d)
         .text((d) => d.toUpperCase());

       const chosen = select.property("value");
       const series = presets[chosen];
       if (!Array.isArray(series) || chosen !== "q1") {
         throw new Error("Expected first option value 'q1', got " + String(chosen));
       }
       // Switching select.value updates selectedIndex / option.selected, and unmatched clears to "".
       select.property("value", "q2");
       if (select.property("value") !== "q2" || select.node().selectedIndex !== 1) {
         throw new Error("Expected select value 'q2' at index 1");
       }
       select.property("value", "nonexistent");
       if (select.property("value") !== "" || select.node().selectedIndex !== -1) {
         throw new Error("Expected unmatched select value to yield '' and index -1");
       }
       select.property("value", "q1");

       // Window listener added via d3.select(window).on() and cleared with null leaves no leak warning.
       const onResize = () => {};
       d3.select(window).on("resize.test", onResize);
       d3.select(window).on("resize.test", null);

       // Selection edge cases: exit() without data(), select(child) datum inheritance, color().copy(), nested groups(), range(0, 5, undefined).
       d3.select(el).exit().remove();
       const holder = d3.select(el).append("div").datum({ x: 42 });
       holder.append("span");
       if (holder.select("span").datum()?.x !== 42) throw new Error("select(child) lost datum");
       if (color("#336699").copy({ opacity: 0.5 }).opacity !== 0.5) throw new Error("color.copy failed");
       const nested = d3.groups(series, (d) => d.k, (d) => d.v);
       if (!Array.isArray(nested[0][1])) throw new Error("d3.groups must nest arrays");
       if (range(0, 5, undefined).length !== 5) throw new Error("range with undefined step failed");

       const svg = create("svg").attr("width", 400).attr("height", 200);
       const stacked = stack().keys(["v"]).order(stackOrderNone).offset(stackOffsetNone)(series);
       if (stacked.length !== 1 || stacked[0].length !== 2) throw new Error("stack failed");
       if (range(3).length !== 3 || ticks(0, 10, 5).length < 2) throw new Error("range/ticks failed");
       if (ascending(1, 2) >= 0 || descending(1, 2) <= 0) throw new Error("comparators failed");
       if (bisector((d) => d.v).left(series, 15) !== 1) throw new Error("bisector failed");
       if (flatGroup(series, (d) => d.k).length !== 2) throw new Error("flatGroup failed");
       scaleSequential(); scaleDiverging(); transition(); color("#fff"); rgb(0, 0, 0);
       el.append(svg.node());
     }`,
  );
  const rD3 = await runChecker(checker, [d3Entry, "--json"]);
  assert.equal(rD3.code, 0, rD3.stderr + rD3.stdout);
  const d3Report = JSON.parse(rD3.stdout);
  assert.equal(d3Report.ok, true, JSON.stringify(d3Report));
  assert.deepEqual(d3Report.warnings, []);

  // Plotly: newPlot/react mount a child into el, relayout handles theme updates, and purge cleans up.
  const plotlyEntry = path.join(dir, "plotly-view.mjs");
  writeFileSync(
    plotlyEntry,
    `import Plotly from "plotly.js";
     export async function render({ el, signal, host }) {
       await Plotly.newPlot(el, [{ type: "bar", x: ["a", "b"], y: [1, 2] }], { title: "Demo" });
       if (!el.querySelector(".js-plotly-plot")) throw new Error("Expected Plotly.newPlot to mount into el");
       const off = host.onContextChange(({ theme }) => {
         Plotly.relayout(el, { paper_bgcolor: theme === "dark" ? "#111" : "#fff" });
       });
       signal.addEventListener("abort", () => {
         off();
         Plotly.purge(el);
       });
     }`,
  );
  const rPlotly = await runChecker(checker, [plotlyEntry, "--json"]);
  assert.equal(rPlotly.code, 0, rPlotly.stderr + rPlotly.stdout);
  const plotlyReport = JSON.parse(rPlotly.stdout);
  assert.equal(plotlyReport.ok, true, JSON.stringify(plotlyReport));
  assert.equal(plotlyReport.themeSwitched, true);
  assert.deepEqual(plotlyReport.warnings, []);
});

test("the offline checker exposes the pinned optional libraries' ESM exports", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-exports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  const entry = path.join(dir, "entry.mjs");
  for (const id of [
    "katex",
    "pele",
    "semiotic/network",
    "semiotic/xy",
    "semiotic/ordinal",
    "lucide-react",
    "topojson-client",
    "maplibre-gl",
    "wavesurfer.js",
    "wavesurfer.js/dist/plugins/regions.esm.js",
    ...Object.keys(viewComponents),
  ]) {
    const module = await import(id);
    const names = (
      id === "maplibre-gl" ? ["default", ...Object.keys(module.default)] : Object.keys(module)
    )
      .filter(
        (name) =>
          !(
            ["lucide-react", "topojson-client"].includes(id) &&
            ["default", "module.exports"].includes(name)
          ),
      )
      .sort();
    writeFileSync(
      entry,
      `import * as lib from "${id}";
      export function render() {
        if (JSON.stringify(Object.keys(lib).sort()) !== ${JSON.stringify(JSON.stringify(names))}) throw Error("Export mismatch for ${id}");
      }`,
    );
    const result = await runChecker(checker, [entry, "--json"]);
    assert.equal(result.code, 0, result.stderr + result.stdout);
  }
});

test("check-view.mjs stubs host.setTooltip and rejects malformed tooltip shapes", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-tooltip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  const validEntry = path.join(dir, "valid.js");
  writeFileSync(
    validEntry,
    `export function render({ host }) {
      host.setTooltip?.({ x: 12, y: 24, title: "Row", rows: [{ key: "Count", value: "3" }] });
      return () => host.setTooltip?.(null);
    }`,
  );
  const ok = await runChecker(checker, [validEntry, "--json"]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);

  const badEntry = path.join(dir, "bad.js");
  writeFileSync(
    badEntry,
    `export function render({ host }) {
      host.setTooltip?.({ x: 12, y: 24, rows: [{ key: "Count", value: 3 }] });
    }`,
  );
  const bad = await runChecker(checker, [badEntry, "--json"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stdout + bad.stderr, /string key and string value/);
});

test("check-view.mjs validates @observablehq/plot stack offsets and warns on function dx/dy in text marks", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-plot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());

  // Valid stack offsets (undefined, null, function, normalize, center, wiggle, expand) and constant dx/dy pass cleanly.
  const validEntry = path.join(dir, "valid-plot.js");
  writeFileSync(
    validEntry,
    `import * as Plot from "@observablehq/plot";
     export function render({ el }) {
       const fig = Plot.plot({
         marks: [
           Plot.stackY({ y: "v" }),
           Plot.stackY({ offset: undefined }, { y: "v" }),
           Plot.stackY1({ offset: null }, { y: "v" }),
           Plot.stackY2({ offset: (series) => series }),
           Plot.stackX({ offset: "normalize" }),
           Plot.stackX1({ offset: "center" }),
           Plot.stackX2({ offset: "wiggle" }, { x: "v" }),
           Plot.stackX({ offset: "silhouette" }),
           Plot.stackX({ offset: "Normalize" }),
           Plot.stackY({ y: "v" }, { offset: "expand" }),
           Plot.text([], { x: "a", y: "b", dx: 6, dy: -4 }),
           Plot.text([], Plot.stackY({ x: "a" })),
           Plot.textX([], { x: "a", dx: 0 }),
           Plot.textY([], { y: "b", dy: 10 }),
         ],
       });
       el.append(fig);
     }`,
  );
  const ok = await runChecker(checker, [validEntry, "--json"]);
  assert.equal(ok.code, 0, ok.stderr + ok.stdout);
  const okReport = JSON.parse(ok.stdout);
  assert.equal(okReport.ok, true);
  assert.deepEqual(okReport.warnings, []);

  // Invalid stack offset (e.g. "none") throws unknown offset in single-arg and two-arg forms.
  for (const [label, call] of [
    ["stackY-none", 'Plot.stackY({ offset: "none", y: "v" })'],
    ["stackX-two-arg", 'Plot.stackX({ x: "v" }, { offset: "none" })'],
    ["stackY1-numeric", "Plot.stackY1({ offset: 42 })"],
  ]) {
    const badStack = path.join(dir, `${label}.js`);
    writeFileSync(
      badStack,
      `import * as Plot from "@observablehq/plot";
       export function render({ el }) {
         el.append(Plot.plot({ marks: [${call}] }));
       }`,
    );
    const res = await runChecker(checker, [badStack, "--json"]);
    assert.notEqual(res.code, 0, label);
    assert.match(res.stdout + res.stderr, /unknown offset:/, label);
  }

  // Function dx / dy on text, textX, textY records runtime warnings.
  const warnText = path.join(dir, "warn-text.js");
  writeFileSync(
    warnText,
    `import * as Plot from "@observablehq/plot";
     export function render({ el }) {
       const fig = Plot.plot({
         marks: [
           Plot.text([], { x: "a", dx: (d) => d.x }),
           Plot.textX([], { x: "a", dy: () => 4 }),
           Plot.textY([], { y: "b", dx: () => 1, dy: () => -1 }),
         ],
       });
       el.append(fig);
     }`,
  );
  const warnRes = await runChecker(checker, [warnText, "--json"]);
  assert.equal(warnRes.code, 0, warnRes.stderr + warnRes.stdout);
  const warnReport = JSON.parse(warnRes.stdout);
  assert.equal(warnReport.ok, true);
  assert.deepEqual(warnReport.warnings, [
    "Plot.text: dx must be a constant number, not a function.",
    "Plot.textX: dy must be a constant number, not a function.",
    "Plot.textY: dx must be a constant number, not a function.",
    "Plot.textY: dy must be a constant number, not a function.",
  ]);

  // CSV ISO dates coerce to Date objects (matching the Pages frame) and barY/barX warn on raw Dates.
  const dateCsv = path.join(dir, "dates.csv");
  writeFileSync(dateCsv, "day,commits\n2026-12-30,8\n2026-12-31,14\n");
  const badDateBar = path.join(dir, "bad-date-bar.js");
  writeFileSync(
    badDateBar,
    `import * as Plot from "@observablehq/plot";
export async function render({ el, model }) {
  const rows = await model.get("metrics").csv();
  el.replaceChildren(Plot.plot({ marks: [Plot.barY(rows, { x: "day", y: "commits" })] }));
}
`,
  );
  const badDateRes = await runChecker(checker, [
    badDateBar,
    "--data",
    `metrics=${dateCsv}`,
    "--json",
  ]);
  assert.equal(badDateRes.code, 0, badDateRes.stderr + badDateRes.stdout);
  assert.match(
    JSON.parse(badDateRes.stdout).warnings.join("\n"),
    /Plot\.barY: x contains Date values on a band scale/,
  );

  const goodDateBar = path.join(dir, "good-date-bar.js");
  writeFileSync(
    goodDateBar,
    `import * as Plot from "@observablehq/plot";
export async function render({ el, model }) {
  const rows = await model.get("metrics").csv();
  const fmt = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));
  el.replaceChildren(Plot.plot({ marks: [Plot.barY(rows, { x: (d) => fmt(d.day), y: "commits" })] }));
}
`,
  );
  const goodDateRes = await runChecker(checker, [
    goodDateBar,
    "--data",
    `metrics=${dateCsv}`,
    "--json",
  ]);
  assert.equal(goodDateRes.code, 0, goodDateRes.stderr + goodDateRes.stdout);
  assert.deepEqual(JSON.parse(goodDateRes.stdout).warnings, []);

  // Invalid calendar dates (2026-02-31) stay strings, zone-less timestamps parse as UTC,
  // and throwing/indexed accessors do not break check-view.
  const edgeCsv = path.join(dir, "edge-dates.csv");
  writeFileSync(edgeCsv, "day,commits\n2026-02-31,8\n2026-12-31T12:00,14\n");
  const edgeDateBar = path.join(dir, "edge-date-bar.js");
  writeFileSync(
    edgeDateBar,
    `import * as Plot from "@observablehq/plot";
export async function render({ el, model }) {
  const rows = await model.get("metrics").csv();
  if (typeof rows[0].day !== "string") throw new Error("2026-02-31 must stay string");
  if (!(rows[1].day instanceof Date) || rows[1].day.toISOString() !== "2026-12-31T12:00:00.000Z") {
    throw new Error("zone-less ISO timestamp must parse as UTC");
  }
  el.replaceChildren(
    Plot.plot({
      marks: [
        Plot.barY([null, ...rows], {
          x: (_, i) => {
            if (i === 0) throw new Error("skip");
            return "ok";
          },
          y: "commits",
        }),
      ],
    }),
  );
}
`,
  );
  const edgeRes = await runChecker(checker, [
    edgeDateBar,
    "--data",
    `metrics=${edgeCsv}`,
    "--json",
  ]);
  assert.equal(edgeRes.code, 0, edgeRes.stderr + edgeRes.stdout);
  assert.deepEqual(JSON.parse(edgeRes.stdout).warnings, []);
});

test("check-view.mjs runs an @nteract/view component with createRender, useData, and useModelState", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-react-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  const csvPath = path.join(dir, "runs.csv");
  writeFileSync(csvPath, "cost,score\n1,0.4\n2,0.9\n");
  const entry = path.join(dir, "explorer.js");
  writeFileSync(
    entry,
    `import { createRender, useData, useModelState } from "@nteract/view";
    function Explorer() {
      const runs = useData("runs");
      const [min, setMin] = useModelState("threshold");
      if (!Array.isArray(runs) || runs.length !== 2) throw new Error("expected 2 rows");
      if (min !== 0.5) throw new Error("expected initial threshold 0.5");
      setMin(0.8);
      return null;
    }
    export default { render: createRender(Explorer) };`,
  );
  const res = await runChecker(checker, [
    entry,
    "--data",
    `runs=${csvPath}`,
    "--state",
    '{"threshold":0.5}',
    "--json",
  ]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);

  // Also accept `export default createRender(...)` and `{ model }` prop destructuring.
  const defaultEntry = path.join(dir, "default-create-render.js");
  writeFileSync(
    defaultEntry,
    `import { createRender } from "@nteract/view";
    export default createRender(({ model }) => {
      if (typeof model?.get !== "function") throw new Error("expected model prop");
      return null;
    });`,
  );
  const defRes = await runChecker(checker, [defaultEntry, "--json"]);
  assert.equal(defRes.code, 0, defRes.stderr + defRes.stdout);
  assert.equal(JSON.parse(defRes.stdout).ok, true);

  // Bare React components (0-arg or 1-arg, with hooks or JSX return, default React import,
  // React 19 use(), or under { render }) fail with an actionable <=200-char createRender hint.
  for (const [name, src] of [
    [
      "bare-0arg-hook-only.js",
      `import { useState } from "react";
      export default function App() { const [x] = useState(0); return x; }`,
    ],
    [
      "bare-0arg-use.js",
      `import { use } from "react";
      export default function App() { return use(null); }`,
    ],
    ["bare-0arg-jsx.js", `export default function App() { return <div>hello</div>; }`],
    [
      "bare-default-react-create-element.js",
      `import React from "react";
      export default function App() { return React.createElement("div", null, "hello"); }`,
    ],
    [
      "bare-default-react-hook.js",
      `import React from "react";
      export default function App() { const [x] = React.useState(0); return x; }`,
    ],
    [
      "bare-1arg-hook.js",
      `import { useState } from "react";
      export default function App({ data }) { const [x] = useState(data?.x ?? 0); return x; }`,
    ],
    [
      "bare-1arg-jsx.js",
      `export default function App({ model }) { return <div>{String(model)}</div>; }`,
    ],
    [
      "bare-object-render.js",
      `function App() { return <div>hello</div>; }
      export default { render: App };`,
    ],
  ]) {
    const p = path.join(dir, name);
    writeFileSync(p, src);
    const bad = await runChecker(checker, [p, "--json"]);
    assert.notEqual(bad.code, 0, `${name} should fail`);
    const rep = JSON.parse(bad.stdout);
    assert.equal(rep.ok, false, name);
    assert.match(rep.errors.join("\n"), /React component exported directly.*createRender/, name);
    const hintLine = rep.errors.join("\n").split("\n")[0];
    assert.ok(hintLine.length <= 200, `${name} hint length ${hintLine.length} > 200`);
  }

  // Unrelated TypeErrors (e.g. reading config.useColors on null) must NOT be rewritten.
  const unrelated = path.join(dir, "unrelated-null.js");
  writeFileSync(
    unrelated,
    `export default { render() { const config = null; return config.useColors; } };`,
  );
  const unrelatedRes = await runChecker(checker, [unrelated, "--json"]);
  assert.notEqual(unrelatedRes.code, 0);
  const unrelatedRep = JSON.parse(unrelatedRes.stdout);
  assert.doesNotMatch(unrelatedRep.errors.join("\n"), /React component exported directly/);
  assert.match(unrelatedRep.errors.join("\n"), /useColors/);

  // createRender + useState returns initial state so stateful views pass offline checks.
  const stateful = path.join(dir, "stateful-create-render.js");
  writeFileSync(
    stateful,
    `import React, { useState } from "react";
    import { createRender } from "@nteract/view";
    function App() {
      const [items] = useState([{ score: 42 }]);
      const el = React.createElement("div", { id: "ok" }, String(items[0].score));
      if (el.props.children !== "42") throw new Error("expected props.children");
      return el;
    }
    export default { render: createRender(App) };`,
  );
  const statefulRes = await runChecker(checker, [stateful, "--json"]);
  assert.equal(statefulRes.code, 0, statefulRes.stderr + statefulRes.stdout);
  assert.equal(JSON.parse(statefulRes.stdout).ok, true);

  // useData() with no alias fails with a clear actionable error instead of silent undefined.
  const noAlias = path.join(dir, "usedata-no-alias.js");
  writeFileSync(
    noAlias,
    `import { createRender, useData } from "@nteract/view";
    function App() { const { grants } = useData(); return <div>{grants?.length}</div>; }
    export default { render: createRender(App) };`,
  );
  const noAliasRes = await runChecker(checker, [noAlias, "--json"]);
  assert.notEqual(noAliasRes.code, 0);
  assert.match(
    JSON.parse(noAliasRes.stdout).errors.join("\n"),
    /useData\(alias\) requires a binding name string/,
  );

  // Every module /llms/views.txt publishes runs through check-view.mjs.
  const { mediaGuide } = await import("../agent-media-guides.ts");
  const examples = [
    ...mediaGuide("/llms/views.txt", "https://example.test").matchAll(/```js\n([\s\S]*?)\n```/g),
  ];
  const parquet = path.join(dir, "activity.parquet");
  writeFileSync(parquet, parquetFixture({ days: 3 }));
  const csv = (name, text) => {
    const file = path.join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  const metrics = csv(
    "metrics.csv",
    "label,value\nAlpha,42\nBeta,18\nLoss,-4\nBlank,\nBad,notanumber\n",
  );
  const explorer = csv(
    "explorer.csv",
    "run,score,latency,tier,baseline\nBase,0.72,180,prod,true\nCand,0.88,120,prod,false\n",
  );
  const inputs = [
    [
      ["--data", `results=${csv("results.csv", "cost,score,active\n1,0.4,true\n2,0.9,false\n")}`],
      "results",
    ],
    [["--data", `activity=${parquet}`], "activity"],
    [[], "region-figure"],
    [["--data", `results=${explorer}`], "explorer"],
    [["--data", `metrics=${metrics}`], "metrics-jsx"],
    [["--data", `metrics=${metrics}`], "metrics-d3"],
  ];
  assert.equal(examples.length, inputs.length);
  for (const [i, [flags, label]] of inputs.entries()) {
    const entry = path.join(dir, `guide-${i}.js`);
    writeFileSync(entry, examples[i][1]);
    const res = await runChecker(checker, [entry, ...flags, "--json"]);
    assert.equal(res.code, 0, `${label} failed: ${res.stderr}${res.stdout}`);
    assert.deepEqual(JSON.parse(res.stdout).warnings, [], label);
  }
});

test("check-view.mjs transpiles JSX view modules and surfaces export/Parquet hints", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-jsx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  const csvPath = path.join(dir, "runs.csv");
  writeFileSync(csvPath, "cost,score\n1,0.4\n2,0.9\n");

  const jsxEntry = path.join(dir, "jsx-view.js");
  writeFileSync(
    jsxEntry,
    `import { createRender, useData, useModelState } from "@nteract/view";
    function App() {
      const runs = useData("runs");
      const [min] = useModelState("threshold");
      return (
        <>
          <div className="summary">{runs.filter((r) => r.score >= min).length}</div>
        </>
      );
    }
    export default { render: createRender(App) };`,
  );
  const jsxRes = await runChecker(checker, [
    jsxEntry,
    "--data",
    `runs=${csvPath}`,
    "--state",
    '{"threshold":0.5}',
    "--json",
  ]);
  assert.equal(jsxRes.code, 0, jsxRes.stderr + jsxRes.stdout);
  assert.equal(JSON.parse(jsxRes.stdout).ok, true);

  const defaultRenderFn = path.join(dir, "default-render-fn.js");
  writeFileSync(
    defaultRenderFn,
    `export default function render({ model, el }) {
      const div = document.createElement("div");
      div.textContent = String(model.get("x"));
      el.appendChild(div);
    }`,
  );
  const fnRes = await runChecker(checker, [defaultRenderFn, "--state", '{"x":7}', "--json"]);
  assert.equal(fnRes.code, 0, fnRes.stderr + fnRes.stdout);
  assert.equal(JSON.parse(fnRes.stdout).ok, true);

  const badCsv = path.join(dir, "bad-csv.js");
  writeFileSync(
    badCsv,
    `export async function render({ model }) { await model.get("runs").json(); }`,
  );
  const csvRes = await runChecker(checker, [badCsv, "--data", `runs=${csvPath}`, "--json"]);
  assert.equal(csvRes.code, 1);
  assert.match(JSON.parse(csvRes.stdout).errors.join("\n"), /runs is CSV .* not JSON/);

  const parquetPath = path.join(dir, "churn.parquet");
  writeFileSync(parquetPath, Buffer.from("PAR1abcdPAR1"));
  const badParquet = path.join(dir, "bad-parquet.js");
  writeFileSync(
    badParquet,
    `export async function render({ model }) { await model.get("churn").json(); }`,
  );
  const pqRes = await runChecker(checker, [badParquet, "--data", `churn=${parquetPath}`, "--json"]);
  assert.equal(pqRes.code, 1);
  assert.match(JSON.parse(pqRes.stdout).errors.join("\n"), /churn is Parquet .* not JSON/);

  const missingDataRes = await runChecker(checker, [
    jsxEntry,
    "--state",
    '{"threshold":0.5}',
    "--json",
  ]);
  assert.equal(missingDataRes.code, 1);
  assert.match(
    JSON.parse(missingDataRes.stdout).warnings.join("\n"),
    /useData\("runs"\) found no binding on model\. Pass --data runs=<path>/,
  );

  const optionalDataEntry = path.join(dir, "optional-data.js");
  writeFileSync(
    optionalDataEntry,
    `import { createRender, useData } from "@nteract/view";
    function App() {
      const notes = useData("notes") ?? [];
      return <div>{notes.length}</div>;
    }
    export default { render: createRender(App) };`,
  );
  const optRes = await runChecker(checker, [optionalDataEntry, "--json"]);
  assert.equal(optRes.code, 0, optRes.stderr + optRes.stdout);
  const optReport = JSON.parse(optRes.stdout);
  assert.equal(optReport.ok, true);
  assert.match(
    optReport.warnings.join("\n"),
    /useData\("notes"\) found no binding on model\. Pass --data notes=<path>/,
  );
});

test("check-view.mjs routes useLocalState through setLocal and never saves it", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pages-check-view-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = path.join(dir, "check-view.mjs");
  writeFileSync(checker, await fetchServedScript());
  const entry = path.join(dir, "local.js");
  writeFileSync(
    entry,
    `import { createRender, useLocalState, useModel } from "@nteract/view";
    function Panel() {
      const model = useModel();
      const calls = [];
      for (const name of ["set", "setLocal", "save_changes"]) {
        const original = model[name];
        model[name] = (...args) => { calls.push(name); return original(...args); };
      }
      const [, setHovered] = useLocalState("hovered");
      setHovered("r1");
      if (calls[0] !== "setLocal" || calls.includes("save_changes")) throw new Error("called " + calls.join());
      if (model.get("hovered") !== "r1") throw new Error("value not set");
      delete model.setLocal;
      setHovered("r2");
      if (model.get("hovered") !== "r2") throw new Error("no fallback to set");
      return null;
    }
    export default { render: createRender(Panel) };`,
  );
  const res = await runChecker(checker, [entry, "--state", '{"hovered":null}', "--json"]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.equal(JSON.parse(res.stdout).ok, true);
});
