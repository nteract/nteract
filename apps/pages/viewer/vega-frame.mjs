// Interactive Vega-Lite renderer inside @nteract/output-frame.
// Bundled into the library catalog as @nteract/vega-chart so Vega and Vega-Lite
// load lazily inside the cross-origin sandboxed frame and stay out of the main
// Pages bundle. Uses vega-interpreter so expressions evaluate under the frame's
// no-eval CSP, while supporting full Vega-Lite interactivity (params, bind
// controls, selections, hover, and tooltips).
import * as vega from "vega";
import * as vl from "vega-lite";
import { expressionInterpreter } from "vega-interpreter";
import { Handler } from "vega-tooltip";

export const CHART_RENDERER = `vega-lite@${vl.version} vega@${vega.version}`;
const DEFAULT_HEIGHT = 260;
const PADDING = 5;
const MIN_WIDTH = 120;
const FALLBACK_FONT = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

/** Light and dark steps of an eight-hue categorical palette. */
const CATEGORY = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"],
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"],
};

/** Refuses external URL loads and link navigation inside Vega. */
export const deniedLoader = Object.freeze({
  load: () => Promise.reject(Error("A chart reads only the datasets it is given.")),
  sanitize: () => Promise.reject(Error("A chart can't load or link to a URL.")),
  http: () => Promise.reject(Error("A chart can't load a URL.")),
  file: () => Promise.reject(Error("A chart can't load a file.")),
});

const isComposite = (spec) =>
  ["concat", "hconcat", "vconcat", "facet", "repeat"].some((key) => key in spec) ||
  ["row", "column", "facet"].some((key) => key in (spec.encoding ?? {}));
const DISCRETE = new Set(["nominal", "ordinal"]);

export function textLimits(spec, width) {
  if (isComposite(spec) || spec.width !== undefined || !(width > 2 * PADDING)) return {};
  const config = spec.config ?? {};
  const limits = {};
  if (config.title?.limit === undefined) limits.title = { limit: width - 2 * PADDING };
  const ownAxisLimit = Object.entries(config).some(
    ([key, value]) => key.startsWith("axis") && value?.titleLimit !== undefined,
  );
  if (!ownAxisLimit) {
    limits.axisX = { titleLimit: { expr: "width" } };
    limits.axisY = { titleLimit: { expr: "height" } };
  }
  return limits;
}

export function sizedSpec(spec, width) {
  if (isComposite(spec)) return spec;
  return {
    ...spec,
    ...(spec.width === undefined && width > 0 && { width: Math.max(MIN_WIDTH, width) }),
    ...(spec.height === undefined &&
      !DISCRETE.has(spec.encoding?.y?.type) && { height: DEFAULT_HEIGHT }),
  };
}

/** Allowlisted HTML input types and attributes for Vega signal bindings,
 * preventing `<input type="image" src="...">` or inline `style="url(...)"`
 * external requests while preserving interactive Vega-Lite controls. */
const ALLOWED_BIND_INPUTS = new Set([
  "range",
  "select",
  "radio",
  "checkbox",
  "text",
  "number",
  "date",
  "time",
  "month",
  "week",
  "search",
  "color",
]);
const ALLOWED_BIND_ATTRS = new Set([
  "input",
  "name",
  "min",
  "max",
  "step",
  "options",
  "labels",
  "placeholder",
  "debounce",
  "element",
]);

export function sanitizeBindings(vgSpec) {
  if (!vgSpec || !Array.isArray(vgSpec.signals)) return vgSpec;
  const signals = vgSpec.signals.map((signal) => {
    if (!signal || typeof signal !== "object" || !signal.bind || typeof signal.bind !== "object")
      return signal;
    const bind = signal.bind;
    if (bind.input !== undefined && !ALLOWED_BIND_INPUTS.has(bind.input)) {
      const { bind: _dropped, ...rest } = signal;
      return rest;
    }
    const clean = {};
    for (const [key, value] of Object.entries(bind)) {
      if (ALLOWED_BIND_ATTRS.has(key)) clean[key] = value;
    }
    return { ...signal, bind: clean };
  });
  return { ...vgSpec, signals };
}

/** Text-only tooltip formatter: escapes all keys and values into a table and
 * never emits `<img>` for an `image` field, preventing URL requests on hover. */
export function formatSafeTooltip(value, sanitize) {
  if (value == null) return "";
  if (typeof value !== "object") return sanitize(String(value));
  const entries = Object.entries(value);
  if (!entries.length) return "";
  const title = Object.hasOwn(value, "title") ? value.title : undefined;
  let html = title != null ? `<h2>${sanitize(String(title))}</h2>` : "";
  const rows = entries.filter(([key]) => key !== "title");
  if (rows.length) {
    html += "<table>";
    for (const [key, cell] of rows) {
      if (cell === undefined) continue;
      const text = cell !== null && typeof cell === "object" ? JSON.stringify(cell) : String(cell);
      html += `<tr><td class="key">${sanitize(key)}:</td><td class="value">${sanitize(text)}</td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

export function compileChart(spec, width, config) {
  const compiled = vl.compile(sizedSpec(spec, width), { config }).spec;
  if (isComposite(spec) || spec.autosize !== undefined) return sanitizeBindings(compiled);
  const type =
    typeof compiled.width === "number"
      ? "fit-x"
      : typeof compiled.height === "number"
        ? "fit-y"
        : "pad";
  return sanitizeBindings({ ...compiled, autosize: { type, contains: "padding" } });
}

function resolveTheme(doc, context) {
  const dark = context?.theme === "dark";
  const vars = context?.styles?.variables ?? {};
  const computed = doc.defaultView?.getComputedStyle?.(doc.documentElement);
  const token = (name, fallback) =>
    vars[name]?.trim() || computed?.getPropertyValue(name)?.trim() || fallback;
  return {
    dark,
    text: token("--foreground", dark ? "#eaecef" : "#111827"),
    muted: token("--muted-foreground", dark ? "#9ca3af" : "#6b7280"),
    line: token("--border", dark ? "#2c3440" : "#e5e7eb"),
    font: token("--output-ui-font", FALLBACK_FONT),
  };
}

export function themeConfig(theme, limits = {}) {
  const category = theme.dark ? CATEGORY.dark : CATEGORY.light;
  return {
    background: null,
    font: theme.font || FALLBACK_FONT,
    view: { stroke: null },
    axis: {
      labelColor: theme.muted,
      titleColor: theme.text,
      gridColor: theme.line,
      domainColor: theme.line,
      tickColor: theme.line,
      labelFontSize: 11,
      titleFontWeight: 500,
    },
    ...(limits.axisX && { axisX: limits.axisX }),
    ...(limits.axisY && { axisY: limits.axisY }),
    legend: { labelColor: theme.muted, titleColor: theme.text },
    title: {
      color: theme.text,
      anchor: "start",
      fontSize: 14,
      fontWeight: 600,
      ...limits.title,
    },
    header: { labelColor: theme.muted, titleColor: theme.text },
    range: { category },
    mark: { color: category[0], tooltip: { content: "encoding" } },
    bar: { cornerRadiusEnd: 4 },
    line: { strokeWidth: 2 },
    point: { size: 64 },
  };
}

const FRAME_CSS = `
body,
main {
  padding: 0;
}
.pages-vega-root {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: visible;
}
.pages-vega-root .vega-embed,
.pages-vega-root > svg {
  display: block;
}
.pages-vega-root .vega-bindings {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1.25rem;
  align-items: center;
  margin-top: 0.5rem;
  padding: 0.25rem 0;
  font-size: 0.85rem;
  color: var(--foreground);
}
.pages-vega-root .vega-bind {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}
.pages-vega-root .vega-bind label {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-weight: 500;
  margin: 0;
}
.pages-vega-root .vega-bind-name {
  color: var(--muted-foreground);
  font-weight: 500;
}
.pages-vega-root .vega-bind input[type="range"] {
  display: inline-block;
  width: 10rem;
  min-height: 28px;
  margin: 0;
}
.pages-vega-root .vega-bind select,
.pages-vega-root .vega-bind input:not([type="range"]):not([type="checkbox"]):not([type="radio"]) {
  padding: 0.25rem 0.5rem;
  min-height: 30px;
}
.pages-vega-root .vega-bind-radio {
  display: inline-flex;
  gap: 0.65rem;
  align-items: center;
}
.vg-tooltip {
  visibility: hidden;
  position: fixed;
  z-index: 60;
  max-width: 320px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--card, var(--background));
  color: var(--card-foreground, var(--foreground));
  box-shadow: 0 4px 16px rgb(0 0 0 / 12%);
  font: 12px/1.4 var(--output-ui-font, system-ui, sans-serif);
  pointer-events: none;
  white-space: pre-line;
}
.vg-tooltip.visible {
  visibility: visible;
}
.vg-tooltip h2 {
  margin: 0 0 6px;
  font-size: 13px;
}
.vg-tooltip table {
  border-spacing: 0;
}
.vg-tooltip td {
  padding: 1px 0;
  vertical-align: text-top;
}
.vg-tooltip td.key {
  max-width: 150px;
  padding-right: 10px;
  overflow: hidden;
  color: var(--muted-foreground);
  text-overflow: ellipsis;
}
.vg-tooltip td.value {
  max-width: 260px;
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  overflow-wrap: anywhere;
}
`;

function ensureStyles(doc) {
  if (doc.querySelector("style[data-pages-vega]")) return;
  const style = doc.createElement("style");
  style.setAttribute("data-pages-vega", "");
  style.textContent = FRAME_CSS;
  doc.head.append(style);
}

/** Normalize BigInt values so Vega arithmetic and formatting never throw. */
function normalizeRows(rows) {
  let hasBigInt = false;
  for (const row of rows) {
    for (const key in row) {
      if (typeof row[key] === "bigint") {
        hasBigInt = true;
        break;
      }
    }
    if (hasBigInt) break;
  }
  if (!hasBigInt) return rows;
  return rows.map((row) => {
    const copy = {};
    for (const key in row) {
      const value = row[key];
      copy[key] = typeof value === "bigint" ? Number(value) : value;
    }
    return copy;
  });
}

async function readDataset(file) {
  if (!file) return [];
  if (file.mimeType === "text/csv") return normalizeRows(Array.from(await file.csv()));
  const table = await file.parquet();
  return normalizeRows(Array.from(table.toArray()));
}

/**
 * Create a module view `render` function for a Vega-Lite `spec`.
 * `datasetBindings` is an array of `[vegaName, modelKey]` pairs (or bare names
 * when both match) mapping each named Vega-Lite dataset to its output-frame
 * model file key.
 */
export function mountVegaChart(spec, datasetBindings = []) {
  const bindings = datasetBindings.map((entry) => (Array.isArray(entry) ? entry : [entry, entry]));
  return async function render({ model, el, signal, host }) {
    const doc = el.ownerDocument;
    ensureStyles(doc);
    const root = doc.createElement("div");
    root.className = "pages-vega-root";
    el.replaceChildren(root);

    const datasets = new Map();
    const loadAll = async () => {
      await Promise.all(
        bindings.map(async ([name, key]) => {
          const rows = await readDataset(model.get(key));
          datasets.set(name, rows);
        }),
      );
    };
    await loadAll();
    if (signal.aborted) return;

    let currentView = null;
    let currentWidth = Math.max(
      MIN_WIDTH,
      Math.floor(el.clientWidth || el.getBoundingClientRect().width || 640),
    );
    let currentContext = host.getContext();
    let generation = 0;

    const disposeView = () => {
      if (!currentView) return;
      try {
        currentView.finalize();
      } catch {
        // Ignore teardown errors on aborted mounts.
      }
      currentView = null;
    };

    const paramNames = Array.isArray(spec.params)
      ? spec.params.map((p) => p?.name).filter((name) => typeof name === "string")
      : [];
    const lastParams = new Map();
    const captureParams = () => {
      if (!currentView || !paramNames.length) return;
      for (const name of paramNames) {
        try {
          lastParams.set(name, currentView.signal(name));
        } catch {
          // Ignore signals absent from the current compiled view.
        }
      }
    };

    const draw = async () => {
      const token = ++generation;
      captureParams();
      const theme = resolveTheme(doc, currentContext);
      const config = themeConfig(theme, textLimits(spec, currentWidth));
      const compiled = compileChart(spec, currentWidth, config);
      const runtime = vega.parse(compiled, null, { ast: true });
      const tooltip = new Handler({
        theme: "pages",
        disableDefaultStyle: true,
        formatTooltip: formatSafeTooltip,
      });
      disposeView();
      root.replaceChildren();
      const view = new vega.View(runtime, {
        expr: expressionInterpreter,
        loader: deniedLoader,
        logLevel: vega.Warn,
        renderer: "svg",
        container: root,
        hover: true,
        tooltip: tooltip.call,
      });
      for (const [name, rows] of datasets) {
        try {
          view.data(name, rows);
        } catch {
          // A dataset not referenced in the compiled view is ignored.
        }
      }
      try {
        await view.runAsync();
        if (lastParams.size && !signal.aborted && token === generation) {
          for (const [name, value] of lastParams) {
            try {
              view.signal(name, value);
            } catch {
              // Ignore signals absent after recompilation.
            }
          }
          await view.runAsync();
        }
      } catch (error) {
        try {
          view.finalize();
        } catch {
          // Ignore teardown errors after failed run.
        }
        throw error;
      }
      if (signal.aborted || token !== generation) {
        try {
          view.finalize();
        } catch {
          // Already superseded.
        }
        return;
      }
      currentView = view;
    };

    await draw();
    if (signal.aborted) {
      disposeView();
      return;
    }

    const stopContext = host.onContextChange((next) => {
      currentContext = next;
      void draw().catch((error) => console.error("Vega-Lite theme redraw failed", error));
    });

    const stopSnapshot = host.onSnapshot?.(async ({ scale = 2 } = {}) => {
      if (!currentView) return null;
      try {
        const canvas = await currentView.toCanvas(scale);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const width = Math.round(canvas.width / scale) || 1;
        const height = Math.round(canvas.height / scale) || 1;
        return { bytes, width, height };
      } catch {
        return null;
      }
    });

    const updateSeq = new Map();
    for (const [name, key] of bindings) {
      model.on(`change:${key}`, () => {
        const seq = (updateSeq.get(key) ?? 0) + 1;
        updateSeq.set(key, seq);
        void readDataset(model.get(key))
          .then(async (rows) => {
            if (signal.aborted || updateSeq.get(key) !== seq) return;
            datasets.set(name, rows);
            if (!currentView) {
              await draw();
              return;
            }
            try {
              currentView.change(
                name,
                vega
                  .changeset()
                  .remove(() => true)
                  .insert(rows),
              );
              await currentView.runAsync();
            } catch {
              if (!signal.aborted && updateSeq.get(key) === seq) await draw();
            }
          })
          .catch((error) => console.error("Vega-Lite dataset update failed", error));
      });
    }

    let resizeTimer = 0;
    const win = doc.defaultView;
    const observer = win?.ResizeObserver
      ? new win.ResizeObserver((entries) => {
          const width = Math.floor(entries[0]?.contentRect?.width ?? el.clientWidth);
          if (width < MIN_WIDTH || Math.abs(width - currentWidth) < 2) return;
          currentWidth = width;
          if (resizeTimer) win.clearTimeout(resizeTimer);
          resizeTimer = win.setTimeout(() => {
            resizeTimer = 0;
            if (!signal.aborted)
              void draw().catch((error) => console.error("Vega-Lite resize failed", error));
          }, 60);
        })
      : null;
    observer?.observe(el);

    return () => {
      if (resizeTimer) win?.clearTimeout(resizeTimer);
      observer?.disconnect();
      stopContext?.();
      stopSnapshot?.();
      disposeView();
    };
  };
}
