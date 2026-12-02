// @ts-check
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

/**
 * @typedef {import("@nteract/output-frame").AnyModel} AnyModel
 * @typedef {import("@nteract/output-frame").FileObject} FileObject
 * @typedef {import("@nteract/output-frame").OutputHostContext} OutputHostContext
 * @typedef {import("@nteract/output-frame").OutputRuntimeHost} OutputRuntimeHost
 * @typedef {{
 *   title?: { limit: number };
 *   axisX?: { titleLimit: { expr: string } };
 *   axisY?: { titleLimit: { expr: string } };
 * }} ChartTextLimits
 * @typedef {{
 *   dark: boolean;
 *   text: string;
 *   muted: string;
 *   line: string;
 *   font: string;
 * }} ChartTheme
 * @typedef {{
 *   model: AnyModel;
 *   el: HTMLElement;
 *   signal: AbortSignal;
 *   host: OutputRuntimeHost;
 * }} VegaFrameRenderProps
 */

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

/** @param {Record<string, unknown>} spec */
const isComposite = (spec) => {
  const encoding =
    spec.encoding && typeof spec.encoding === "object"
      ? /** @type {Record<string, unknown>} */ (spec.encoding)
      : {};
  return (
    ["concat", "hconcat", "vconcat", "facet", "repeat"].some((key) => key in spec) ||
    ["row", "column", "facet"].some((key) => key in encoding)
  );
};
const DISCRETE = new Set(["nominal", "ordinal"]);

/** Space around a single or layered chart's drawing. The sides keep only
 * the 2px that Vega's text measurement can miss a label's rendered width
 * by, so the axes sit at the Page's text column edges without clipping the
 * first or last label. */
const SIDE_PADDING = 2;
export const FRAME_PADDING = Object.freeze({
  top: PADDING,
  right: SIDE_PADDING,
  bottom: PADDING,
  left: SIDE_PADDING,
});

/** `spec` with a `"container"` width or height left unset. The frame is the
 * container: its width is the column the chart fills, and its height follows
 * the chart, so a container height has nothing to fill. Vega's own container
 * sizing would add the axes to the container's width.
 * @param {Record<string, unknown>} spec
 * @returns {Record<string, unknown>} */
export function frameSize(spec) {
  if (spec.width !== "container" && spec.height !== "container") return spec;
  const { width, height, ...rest } = spec;
  return {
    ...rest,
    ...(width !== "container" && width !== undefined && { width }),
    ...(height !== "container" && height !== undefined && { height }),
  };
}

/** Whether a frame now `width` px wide redraws a chart drawn at `drawn` px.
 * Any narrower frame does: a chart even one pixel wider than its frame
 * scrolls. A frame less than two pixels wider keeps the drawing, so a
 * fractional column settling between two whole widths doesn't redraw twice.
 * @param {number} width
 * @param {number} drawn
 * @returns {boolean} */
export const redrawsAt = (width, drawn) =>
  width >= MIN_WIDTH && (width < drawn || width - drawn >= 2);

/**
 * @param {Record<string, unknown>} spec
 * @param {number} width
 * @returns {ChartTextLimits}
 */
export function textLimits(spec, width) {
  const own = frameSize(spec);
  if (isComposite(own) || own.width !== undefined || !(width > 2 * SIDE_PADDING)) return {};
  const config =
    own.config && typeof own.config === "object"
      ? /** @type {Record<string, unknown>} */ (own.config)
      : {};
  /** @type {ChartTextLimits} */
  const limits = {};
  const titleConfig =
    config.title && typeof config.title === "object"
      ? /** @type {{ limit?: unknown }} */ (config.title)
      : undefined;
  if (titleConfig?.limit === undefined) limits.title = { limit: width - 2 * SIDE_PADDING };
  const ownAxisLimit = Object.entries(config).some(([key, value]) => {
    if (!key.startsWith("axis") || !value || typeof value !== "object") return false;
    const record = /** @type {{ titleLimit?: unknown }} */ (value);
    return record.titleLimit !== undefined;
  });
  if (!ownAxisLimit) {
    limits.axisX = { titleLimit: { expr: "width" } };
    limits.axisY = { titleLimit: { expr: "height" } };
  }
  return limits;
}

/** A single or layered `spec` sized for a frame `width` px wide: the frame's
 * width unless the spec sets its own, and a default plot height. A composite
 * spec keeps the size Vega-Lite gives it.
 * @param {Record<string, unknown>} spec
 * @param {number} width
 * @returns {Record<string, unknown>} */
export function sizedSpec(spec, width) {
  if (isComposite(spec)) return spec;
  const own = frameSize(spec);
  const encoding =
    own.encoding && typeof own.encoding === "object"
      ? /** @type {Record<string, unknown>} */ (own.encoding)
      : undefined;
  const yEncoding =
    encoding?.y && typeof encoding.y === "object"
      ? /** @type {{ type?: unknown }} */ (encoding.y)
      : undefined;
  const yType = typeof yEncoding?.type === "string" ? yEncoding.type : "";
  return {
    ...own,
    ...(own.width === undefined && width > 0 && { width: Math.max(MIN_WIDTH, width) }),
    ...(own.height === undefined && !DISCRETE.has(yType) && { height: DEFAULT_HEIGHT }),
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
]);

/**
 * @param {unknown} signals
 * @returns {unknown[]}
 */
function sanitizeSignals(signals) {
  const list = Array.isArray(signals) ? signals : [signals];
  /** @type {unknown[]} */
  const result = [];
  for (const signal of list) {
    // Strip user-defined "cursor" signals so a spec cannot override Vega's
    // internal cursor signal with a runtime expression like `'ur'+'l(...)'`.
    if (signal && typeof signal === "object") {
      const record = /** @type {Record<string, unknown>} */ (signal);
      if (record.name === "cursor") continue;
      if (!("bind" in record)) {
        result.push(signal);
        continue;
      }
      const bind = record.bind;
      const bindRecord =
        bind && typeof bind === "object" ? /** @type {Record<string, unknown>} */ (bind) : null;
      if (
        !bindRecord ||
        typeof bindRecord.input !== "string" ||
        !ALLOWED_BIND_INPUTS.has(bindRecord.input)
      ) {
        const { bind: _dropped, ...rest } = record;
        result.push(rest);
        continue;
      }
      /** @type {Record<string, unknown>} */
      const clean = {};
      for (const [key, value] of Object.entries(bindRecord)) {
        if (ALLOWED_BIND_ATTRS.has(key)) clean[key] = value;
      }
      result.push({ ...record, bind: clean });
      continue;
    }
    result.push(signal);
  }
  return result;
}

/**
 * @param {unknown} marks
 * @returns {unknown[]}
 */
function sanitizeMarks(marks) {
  const list = Array.isArray(marks) ? marks : [marks];
  return list.map((mark) => {
    if (!mark || typeof mark !== "object") return mark;
    const record = /** @type {Record<string, unknown>} */ (mark);
    const hasSignals = record.signals != null;
    const hasMarks = record.marks != null;
    if (!hasSignals && !hasMarks) return mark;
    return {
      ...record,
      ...(hasSignals && { signals: sanitizeSignals(record.signals) }),
      ...(hasMarks && { marks: sanitizeMarks(record.marks) }),
    };
  });
}

/**
 * @template T
 * @param {T} vgSpec
 * @returns {T}
 */
export function sanitizeBindings(vgSpec) {
  if (!vgSpec || typeof vgSpec !== "object") return vgSpec;
  const record = /** @type {Record<string, unknown>} */ (vgSpec);
  const hasSignals = record.signals != null;
  const hasMarks = record.marks != null;
  const configRecord =
    record.config && typeof record.config === "object"
      ? /** @type {Record<string, unknown>} */ (record.config)
      : null;
  const hasConfigSignals = configRecord != null && configRecord.signals != null;
  if (!hasSignals && !hasMarks && !hasConfigSignals) return vgSpec;
  return /** @type {T} */ ({
    ...record,
    ...(hasSignals && { signals: sanitizeSignals(record.signals) }),
    ...(hasMarks && { marks: sanitizeMarks(record.marks) }),
    ...(hasConfigSignals &&
      configRecord && {
        config: { ...configRecord, signals: sanitizeSignals(configRecord.signals) },
      }),
  });
}

const CHART_CURSORS = new Set([
  "auto",
  "default",
  "none",
  "context-menu",
  "help",
  "pointer",
  "progress",
  "wait",
  "cell",
  "crosshair",
  "text",
  "vertical-text",
  "alias",
  "copy",
  "move",
  "no-drop",
  "not-allowed",
  "grab",
  "grabbing",
  "all-scroll",
  "col-resize",
  "row-resize",
  "n-resize",
  "e-resize",
  "s-resize",
  "w-resize",
  "ne-resize",
  "nw-resize",
  "se-resize",
  "sw-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "zoom-in",
  "zoom-out",
]);

const PAINT =
  /^(?:#[0-9a-f]{3,8}|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()\\;:"']*\))$/i;
const BLENDS = new Set([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);
const CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})\s?|(.))/gs;
const CSS_RESOURCE = /(?:^|[^\w-])(?:url|src|image-set|-webkit-image-set)\(/i;
/** @param {string} text */
const loadsResource = (text) =>
  CSS_RESOURCE.test(
    text.replace(CSS_ESCAPE, (_m, hex, char) =>
      hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff) || 0xfffd) : char,
    ),
  );
/**
 * @param {unknown} value
 * @returns {string | null}
 */
const safeColor = (value) => (typeof value === "string" && PAINT.test(value.trim()) ? value : null);

/** A fill or stroke the SVG renderer may write: a color, or a gradient whose
 * stops are colors. Vega writes its own `url(#id)` for a gradient.
 * @param {unknown} value
 * @returns {unknown} */
export function safePaint(value) {
  if (value && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    if (record.gradient) {
      for (const stop of Array.isArray(record.stops) ? record.stops : []) {
        if (stop && typeof stop === "object") {
          const stopRecord = /** @type {Record<string, unknown>} */ (stop);
          stopRecord.color = safeColor(stopRecord.color) ?? "transparent";
        }
      }
      return Array.isArray(record.stops) ? value : null;
    }
  }
  return safeColor(value);
}

/** Clean scene item properties that reach SVG attributes, inline CSS, or cursor.
 * @param {Record<string, unknown>} item */
export function cleanItem(item) {
  for (const key of ["fill", "stroke"])
    if (item[key] != null) {
      const safe = safePaint(item[key]);
      if (safe !== item[key]) item[key] = safe;
    }
  if (
    item.font != null &&
    (typeof item.font !== "string" || loadsResource(item.font) || /[\\();{}]/.test(item.font))
  )
    item.font = null;
  if (item.blend != null && (typeof item.blend !== "string" || !BLENDS.has(item.blend)))
    item.blend = null;
  if (item.cursor != null && (typeof item.cursor !== "string" || !CHART_CURSORS.has(item.cursor)))
    item.cursor = null;
}

/**
 * Vega's runtime exports `SVGRenderer` and `renderModule` even though
 * `vega-typings` omits those scenegraph internals.
 * @typedef {{
 *   new (...args: unknown[]): {
 *     _update(mdef: unknown, el: unknown, item: unknown): unknown;
 *     style(el: unknown, item: unknown): unknown;
 *     background(color?: string | null): unknown;
 *   };
 * }} VegaSVGRendererCtor
 * @typedef {{
 *   SVGRenderer: VegaSVGRendererCtor;
 *   renderModule: (name: string, module?: Record<string, unknown>) => Record<string, unknown>;
 * }} VegaRendererExports
 */
const vegaRender = /** @type {VegaRendererExports} */ (/** @type {unknown} */ (vega));

/** Vega's SVG renderer with per-item sanitization before DOM writes. */
class PagesSVGRenderer extends vegaRender.SVGRenderer {
  /**
   * @param {unknown} mdef
   * @param {unknown} el
   * @param {Record<string, unknown> | null | undefined} item
   */
  _update(mdef, el, item) {
    if (item) cleanItem(item);
    return super._update(mdef, el, item);
  }
  /**
   * @param {unknown} el
   * @param {Record<string, unknown> | null | undefined} item
   */
  style(el, item) {
    if (item) cleanItem(item);
    return super.style(el, item);
  }
  /** @param {unknown} [color] */
  background(color) {
    if (!arguments.length) return super.background();
    return super.background(safeColor(color));
  }
}

/** Keep cursor updates scoped to `root` and clear any value outside
 * `CHART_CURSORS` after Vega's own `setCursor` writer runs. Registering via
 * `view.add(..., { cursor })` after `new vega.View(...)` guarantees a strictly
 * higher dataflow rank than `initializeCursor`'s writer (unlike
 * `addSignalListener`, which shares the signal's rank and runs before it).
 * @param {vega.View} view
 * @param {HTMLElement} root */
export function installCursorGuard(view, root) {
  view.globalCursor(false);
  const internal = /** @type {{
   *   _signals?: Record<string, unknown>;
   *   add: (op: unknown, update: () => void, params: Record<string, unknown>) => unknown;
   * }} */ (/** @type {unknown} */ (view));
  if (!internal._signals?.cursor) return;
  internal.add(
    null,
    () => {
      const cur = root.style.cursor;
      if (cur && !CHART_CURSORS.has(cur)) root.style.removeProperty("cursor");
    },
    { cursor: internal._signals.cursor },
  );
}

const PAGES_SVG_RENDERER = "pages-svg";
vegaRender.renderModule(PAGES_SVG_RENDERER, {
  ...vegaRender.renderModule("svg"),
  renderer: PagesSVGRenderer,
});

const TOOLTIP_ROWS_MAX = 40;
const TOOLTIP_TEXT_MAX = 400;

/** @param {string} text */
function clampTooltipText(text) {
  return text.length > TOOLTIP_TEXT_MAX ? `${text.slice(0, TOOLTIP_TEXT_MAX - 1)}…` : text;
}

/**
 * @param {unknown} item
 * @returns {string}
 */
function tooltipCellText(item) {
  if (item == null) return "";
  if (typeof item === "string") return clampTooltipText(item);
  if (item instanceof Date)
    return Number.isNaN(item.getTime()) ? "Invalid date" : item.toISOString();
  if (typeof item !== "object") return clampTooltipText(String(item));
  try {
    const serialized = JSON.stringify(item, (_key, val) =>
      typeof val === "bigint" ? val.toString() : val,
    );
    return clampTooltipText(serialized ?? "[Value]");
  } catch {
    return "[Value]";
  }
}

/** Text-only tooltip formatter: escapes all keys and values into a bounded
 * table and never emits `<img>` for an `image` field.
 * @param {unknown} value
 * @param {(text: string) => string} sanitize
 * @returns {string} */
export function formatSafeTooltip(value, sanitize) {
  if (value == null) return "";
  if (typeof value !== "object" || value instanceof Date || Array.isArray(value))
    return sanitize(tooltipCellText(value));
  const record = /** @type {Record<string, unknown>} */ (value);
  const entries = Object.entries(record);
  if (!entries.length) return "";
  const title = Object.hasOwn(record, "title") ? record.title : undefined;
  let html = title != null ? `<h2>${sanitize(tooltipCellText(title))}</h2>` : "";
  const rows = entries.filter(([key, cell]) => key !== "title" && cell !== undefined);
  if (rows.length) {
    html += "<table>";
    const shown = Math.min(rows.length, TOOLTIP_ROWS_MAX);
    for (let i = 0; i < shown; i++) {
      const [key, cell] = rows[i];
      html += `<tr><td class="key">${sanitize(clampTooltipText(key))}:</td><td class="value">${sanitize(tooltipCellText(cell))}</td></tr>`;
    }
    if (rows.length > TOOLTIP_ROWS_MAX) {
      html += `<tr><td class="key">…</td><td class="value">more fields</td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

/** Whether `autosize` names its own type: a string, or an object with
 * `type`. An object with only options (`resize`, `contains`) does not.
 * @param {unknown} autosize
 * @returns {boolean} */
const namesAutosizeType = (autosize) => {
  if (typeof autosize === "string") return true;
  if (autosize == null || typeof autosize !== "object") return false;
  const record = /** @type {{ type?: unknown }} */ (autosize);
  return record.type !== undefined;
};

/** Compile `spec` for a frame `width` px wide. A single or layered chart
 * with a numeric width fits it with its axes and labels inside (`fit-x`); one
 * whose width comes from a step fits its height instead. Only a spec's own
 * width can make it wider than the frame. A spec's `autosize` that names a
 * type is the spec's; one with only options keeps them under the frame's
 * type. A padding the spec or its config sets is the spec's.
 * @param {Record<string, unknown>} spec
 * @param {number} width
 * @param {vl.Config} config
 * @returns {vega.Spec} */
export function compileChart(spec, width, config) {
  const sized = /** @type {vl.TopLevelSpec} */ (/** @type {unknown} */ (sizedSpec(spec, width)));
  const compiled = vl.compile(sized, { config }).spec;
  if (isComposite(spec) || namesAutosizeType(spec.autosize)) return sanitizeBindings(compiled);
  const type =
    typeof compiled.width === "number"
      ? "fit-x"
      : typeof compiled.height === "number"
        ? "fit-y"
        : "pad";
  const options =
    typeof spec.autosize === "object" && spec.autosize
      ? /** @type {Record<string, unknown>} */ (spec.autosize)
      : {};
  const specConfig =
    spec.config && typeof spec.config === "object"
      ? /** @type {{ padding?: unknown }} */ (spec.config)
      : undefined;
  const ownPadding = spec.padding !== undefined || specConfig?.padding !== undefined;
  const merged = /** @type {vega.Spec} */ (
    /** @type {unknown} */ ({
      ...compiled,
      autosize: { ...options, type, contains: "padding" },
      ...(!ownPadding && { padding: FRAME_PADDING }),
    })
  );
  return sanitizeBindings(merged);
}

/**
 * @param {Document} doc
 * @param {Readonly<OutputHostContext> | null | undefined} context
 * @returns {ChartTheme}
 */
function resolveTheme(doc, context) {
  const dark = context?.theme === "dark";
  const vars = context?.styles?.variables ?? {};
  const computed = doc.defaultView?.getComputedStyle?.(doc.documentElement);
  /**
   * @param {string} name
   * @param {string} fallback
   */
  const token = (name, fallback) =>
    vars[name]?.trim() || computed?.getPropertyValue(name)?.trim() || fallback;
  // Filter color tokens through safeColor so CSS expressions like color-mix()
  // from @nteract/output-frame's fallback stylesheet fall back to hex defaults
  // instead of being stripped to null by PagesSVGRenderer.
  /**
   * @param {string} name
   * @param {string} fallback
   */
  const colorToken = (name, fallback) =>
    safeColor(vars[name]?.trim()) ||
    safeColor(computed?.getPropertyValue(name)?.trim()) ||
    fallback;
  return {
    dark,
    text: colorToken("--foreground", dark ? "#eaecef" : "#111827"),
    muted: colorToken("--muted-foreground", dark ? "#9ca3af" : "#6b7280"),
    line: colorToken("--border", dark ? "#2c3440" : "#e5e7eb"),
    font: token("--output-ui-font", FALLBACK_FONT),
  };
}

/**
 * @param {ChartTheme} theme
 * @param {ChartTextLimits} [limits]
 * @returns {vl.Config}
 */
export function themeConfig(theme, limits = {}) {
  const category = theme.dark ? CATEGORY.dark : CATEGORY.light;
  return /** @type {vl.Config} */ (
    /** @type {unknown} */ ({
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
    })
  );
}

const FRAME_CSS = `
:root,
body {
  background: transparent;
}
body,
main {
  padding: 0;
}
/* A single or layered chart fits the frame's width; a composite or a spec's
   own wider width scrolls sideways. */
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
/* Vega adds the bindings element to every view; without controls it would
   leave its margin and padding under the chart. */
.pages-vega-root .vega-bindings:empty {
  display: none;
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

/** @param {Document} doc */
function ensureStyles(doc) {
  if (doc.querySelector("style[data-pages-vega]")) return;
  const style = doc.createElement("style");
  style.setAttribute("data-pages-vega", "");
  style.textContent = FRAME_CSS;
  doc.head.append(style);
}

/** Normalize BigInt values so Vega arithmetic and formatting never throw.
 * @param {Record<string, unknown>[]} rows
 * @returns {Record<string, unknown>[]} */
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
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const key in row) {
      const value = row[key];
      copy[key] = typeof value === "bigint" ? Number(value) : value;
    }
    return copy;
  });
}

/**
 * @param {FileObject | null | undefined} file
 * @returns {Promise<Record<string, unknown>[]>}
 */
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
 * @param {Record<string, unknown>} spec
 * @param {readonly (string | readonly [string, string])[]} [datasetBindings]
 * @returns {(props: VegaFrameRenderProps) => Promise<(() => void) | undefined>}
 */
export function mountVegaChart(spec, datasetBindings = []) {
  /** @type {readonly (readonly [string, string])[]} */
  const bindings = datasetBindings.map((entry) =>
    typeof entry === "string" ? /** @type {const} */ ([entry, entry]) : entry,
  );
  return async function render({ model, el, signal, host }) {
    const doc = el.ownerDocument;
    ensureStyles(doc);
    const root = doc.createElement("div");
    root.className = "pages-vega-root";
    el.replaceChildren(root);

    /** @type {Map<string, Record<string, unknown>[]>} */
    const datasets = new Map();
    const loadAll = async () => {
      await Promise.all(
        bindings.map(async ([name, key]) => {
          const file = /** @type {FileObject | null | undefined} */ (model.get(key));
          const rows = await readDataset(file);
          datasets.set(name, rows);
        }),
      );
    };
    await loadAll();
    if (signal.aborted) return;

    /** @type {vega.View | null} */
    let currentView = null;
    let drawing = false;
    // The layout width, rounded down: `clientWidth` rounds a fractional
    // column up, a fraction of a pixel wider than the frame.
    let currentWidth = Math.max(
      MIN_WIDTH,
      Math.floor(el.getBoundingClientRect().width || el.clientWidth || 640),
    );
    let currentContext = host.getContext();
    let generation = 0;

    const disposeView = () => {
      if (!currentView) return;
      const closing = currentView;
      currentView = null;
      try {
        closing.finalize();
      } catch {
        // Ignore teardown errors on aborted mounts.
      }
    };

    const paramNames = Array.isArray(spec.params)
      ? spec.params
          .map((p) => {
            if (!p || typeof p !== "object") return undefined;
            const record = /** @type {{ name?: unknown }} */ (p);
            return record.name;
          })
          .filter((name) => typeof name === "string")
      : [];
    /** @type {Map<string, unknown>} */
    const lastParams = new Map();
    const captureParams = () => {
      if (!currentView || drawing || !paramNames.length) return;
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
      const runtime = vega.parse(compiled, undefined, { ast: true });
      const tooltip = new Handler({
        theme: "pages",
        disableDefaultStyle: true,
        formatTooltip: formatSafeTooltip,
      });
      disposeView();
      root.replaceChildren();
      const view = new vega.View(runtime, {
        expr: expressionInterpreter,
        loader: /** @type {vega.Loader} */ (/** @type {unknown} */ (deniedLoader)),
        logLevel: vega.Warn,
        renderer: /** @type {vega.Renderers} */ (/** @type {unknown} */ (PAGES_SVG_RENDERER)),
        container: root,
        hover: true,
        tooltip: tooltip.call,
      });
      installCursorGuard(view, root);
      // Track the mounted view immediately so supersede or abort finalizes it
      // even if `runAsync()` is still in flight.
      currentView = view;
      drawing = true;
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
        if (currentView === view) {
          currentView = null;
          drawing = false;
        }
        try {
          view.finalize();
        } catch {
          // Ignore teardown errors after failed run.
        }
        throw error;
      }
      if (signal.aborted || token !== generation) {
        if (currentView === view) {
          currentView = null;
          drawing = false;
        }
        try {
          view.finalize();
        } catch {
          // Already superseded.
        }
        return;
      }
      drawing = false;
    };

    let mounted = false;
    let pendingContextRedraw = false;
    const stopContext = host.onContextChange((next) => {
      currentContext = next;
      if (!mounted) {
        pendingContextRedraw = true;
        return;
      }
      void draw().catch((error) => console.error("Vega-Lite theme redraw failed", error));
    });

    try {
      await draw();
      while (pendingContextRedraw && !signal.aborted) {
        pendingContextRedraw = false;
        await draw();
      }
    } catch (error) {
      stopContext?.();
      disposeView();
      throw error;
    }
    if (signal.aborted) {
      stopContext?.();
      disposeView();
      return;
    }
    mounted = true;

    const stopSnapshot = host.onSnapshot?.(async ({ scale = 2 } = { scale: 2 }) => {
      if (!currentView || drawing) return null;
      const safeScale = Number.isFinite(scale) && scale > 0 ? Math.min(scale, 4) : 2;
      try {
        const canvas = await currentView.toCanvas(safeScale);
        /** @type {Blob | null} */
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const width = Math.round(canvas.width / safeScale) || 1;
        const height = Math.round(canvas.height / safeScale) || 1;
        return { bytes, width, height };
      } catch {
        return null;
      }
    });

    /** @type {Map<string, number>} */
    const updateSeq = new Map();
    for (const [name, key] of bindings) {
      model.on(`change:${key}`, () => {
        const seq = (updateSeq.get(key) ?? 0) + 1;
        updateSeq.set(key, seq);
        const file = /** @type {FileObject | null | undefined} */ (model.get(key));
        void readDataset(file)
          .then(async (rows) => {
            if (signal.aborted || updateSeq.get(key) !== seq) return;
            datasets.set(name, rows);
            if (!currentView || drawing) {
              await draw();
              return;
            }
            const targetView = currentView;
            try {
              targetView.change(
                name,
                vega
                  .changeset()
                  .remove(() => true)
                  .insert(rows),
              );
              await targetView.runAsync();
            } catch {
              if (!signal.aborted && targetView === currentView && updateSeq.get(key) === seq)
                await draw();
            }
          })
          .catch((error) => console.error("Vega-Lite dataset update failed", error));
      });
    }

    let resizeTimer = 0;
    const win = doc.defaultView;
    const observer = win?.ResizeObserver
      ? new win.ResizeObserver((entries) => {
          const width = Math.floor(
            entries[0]?.contentRect?.width ?? el.getBoundingClientRect().width,
          );
          if (!redrawsAt(width, currentWidth)) return;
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
