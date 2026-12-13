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

export type AnyModel = import("@nteract/output-frame").AnyModel;
export type FileObject = import("@nteract/output-frame").FileObject;
export type OutputHostContext = import("@nteract/output-frame").OutputHostContext;
export type OutputRuntimeHost = import("@nteract/output-frame").OutputRuntimeHost;
export type OutputTooltip = import("@nteract/output-frame").OutputTooltip;
export type OutputTooltipRow = import("@nteract/output-frame").OutputTooltipRow;
export type ChartTextLimits = {
  title?: { limit: number };
  axisX?: { titleLimit: { expr: string } };
  axisY?: { titleLimit: { expr: string } };
};
export type ChartTheme = {
  dark: boolean;
  text: string;
  muted: string;
  line: string;
  font: string;
};
export type VegaFrameRenderProps = {
  model: AnyModel;
  el: HTMLElement;
  signal: AbortSignal;
  host: OutputRuntimeHost;
};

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

const isComposite = (spec: Record<string, unknown>) => {
  const encoding =
    spec.encoding && typeof spec.encoding === "object"
      ? (spec.encoding as Record<string, unknown>)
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

/**
 * `spec` with a `"container"` width or height left unset. The frame is the
 * container: its width is the column the chart fills, and its height follows
 * the chart, so a container height has nothing to fill. Vega's own container
 * sizing would add the axes to the container's width.
 */
export function frameSize(spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.width !== "container" && spec.height !== "container") return spec;
  const { width, height, ...rest } = spec;
  return {
    ...rest,
    ...(width !== "container" && width !== undefined && { width }),
    ...(height !== "container" && height !== undefined && { height }),
  };
}

/**
 * Whether a frame now `width` px wide redraws a chart drawn at `drawn` px.
 * Any narrower frame does: a chart even one pixel wider than its frame
 * scrolls. A frame less than two pixels wider keeps the drawing, so a
 * fractional column settling between two whole widths doesn't redraw twice.
 */
export const redrawsAt = (width: number, drawn: number): boolean =>
  width >= MIN_WIDTH && (width < drawn || width - drawn >= 2);

export function textLimits(spec: Record<string, unknown>, width: number): ChartTextLimits {
  const own = frameSize(spec);
  if (isComposite(own) || own.width !== undefined || !(width > 2 * SIDE_PADDING)) return {};
  const config =
    own.config && typeof own.config === "object" ? (own.config as Record<string, unknown>) : {};

  const limits: ChartTextLimits = {};
  const titleConfig =
    config.title && typeof config.title === "object"
      ? (config.title as { limit?: unknown })
      : undefined;
  if (titleConfig?.limit === undefined) limits.title = { limit: width - 2 * SIDE_PADDING };
  const ownAxisLimit = Object.entries(config).some(([key, value]) => {
    if (!key.startsWith("axis") || !value || typeof value !== "object") return false;
    const record = value as { titleLimit?: unknown };
    return record.titleLimit !== undefined;
  });
  if (!ownAxisLimit) {
    limits.axisX = { titleLimit: { expr: "width" } };
    limits.axisY = { titleLimit: { expr: "height" } };
  }
  return limits;
}

/**
 * A single or layered `spec` sized for a frame `width` px wide: the frame's
 * width unless the spec sets its own, and a default plot height. A composite
 * spec keeps the size Vega-Lite gives it.
 */
export function sizedSpec(spec: Record<string, unknown>, width: number): Record<string, unknown> {
  if (isComposite(spec)) return spec;
  const own = frameSize(spec);
  const encoding =
    own.encoding && typeof own.encoding === "object"
      ? (own.encoding as Record<string, unknown>)
      : undefined;
  const yEncoding =
    encoding?.y && typeof encoding.y === "object" ? (encoding.y as { type?: unknown }) : undefined;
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

function sanitizeSignals(signals: unknown): unknown[] {
  const list = Array.isArray(signals) ? signals : [signals];

  const result: unknown[] = [];
  for (const signal of list) {
    // Strip user-defined "cursor" signals so a spec cannot override Vega's
    // internal cursor signal with a runtime expression like `'ur'+'l(...)'`.
    if (signal && typeof signal === "object") {
      const record = signal as Record<string, unknown>;
      if (record.name === "cursor") continue;
      if (!("bind" in record)) {
        result.push(signal);
        continue;
      }
      const bind = record.bind;
      const bindRecord =
        bind && typeof bind === "object" ? (bind as Record<string, unknown>) : null;
      if (
        !bindRecord ||
        typeof bindRecord.input !== "string" ||
        !ALLOWED_BIND_INPUTS.has(bindRecord.input)
      ) {
        const { bind: _dropped, ...rest } = record;
        result.push(rest);
        continue;
      }

      const clean: Record<string, unknown> = {};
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

function sanitizeMarks(marks: unknown): unknown[] {
  const list = Array.isArray(marks) ? marks : [marks];
  return list.map((mark) => {
    if (!mark || typeof mark !== "object") return mark;
    const record = mark as Record<string, unknown>;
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

export function sanitizeBindings<T>(vgSpec: T): T {
  if (!vgSpec || typeof vgSpec !== "object") return vgSpec;
  const record = vgSpec as Record<string, unknown>;
  const hasSignals = record.signals != null;
  const hasMarks = record.marks != null;
  const configRecord =
    record.config && typeof record.config === "object"
      ? (record.config as Record<string, unknown>)
      : null;
  const hasConfigSignals = configRecord != null && configRecord.signals != null;
  if (!hasSignals && !hasMarks && !hasConfigSignals) return vgSpec;
  return {
    ...record,
    ...(hasSignals && { signals: sanitizeSignals(record.signals) }),
    ...(hasMarks && { marks: sanitizeMarks(record.marks) }),
    ...(hasConfigSignals &&
      configRecord && {
        config: { ...configRecord, signals: sanitizeSignals(configRecord.signals) },
      }),
  } as T;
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

const loadsResource = (text: string) =>
  CSS_RESOURCE.test(
    text.replace(CSS_ESCAPE, (_m, hex, char) =>
      hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff) || 0xfffd) : char,
    ),
  );

const safeColor = (value: unknown): string | null =>
  typeof value === "string" && PAINT.test(value.trim()) ? value : null;

/**
 * A fill or stroke the SVG renderer may write: a color, or a gradient whose
 * stops are colors. Vega writes its own `url(#id)` for a gradient.
 */
export function safePaint(value: unknown): unknown {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.gradient) {
      for (const stop of Array.isArray(record.stops) ? record.stops : []) {
        if (stop && typeof stop === "object") {
          const stopRecord = stop as Record<string, unknown>;
          stopRecord.color = safeColor(stopRecord.color) ?? "transparent";
        }
      }
      return Array.isArray(record.stops) ? value : null;
    }
  }
  return safeColor(value);
}

/**
 * Clean scene item properties that reach SVG attributes, inline CSS, or cursor.
 */
export function cleanItem(item: Record<string, unknown>) {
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
 */
export type VegaSVGRendererCtor = {
  new (...args: unknown[]): {
    _update(mdef: unknown, el: unknown, item: unknown): unknown;
    style(el: unknown, item: unknown): unknown;
    background(color?: string | null): unknown;
  };
};
export type VegaRendererExports = {
  SVGRenderer: VegaSVGRendererCtor;
  renderModule: (name: string, module?: Record<string, unknown>) => Record<string, unknown>;
};
const vegaRender = vega as typeof vega & VegaRendererExports;

/** Vega's SVG renderer with per-item sanitization before DOM writes. */
class PagesSVGRenderer extends vegaRender.SVGRenderer {
  override _update(mdef: unknown, el: unknown, item: Record<string, unknown> | null | undefined) {
    if (item) cleanItem(item);
    return super._update(mdef, el, item);
  }

  override style(el: unknown, item: Record<string, unknown> | null | undefined) {
    if (item) cleanItem(item);
    return super.style(el, item);
  }

  override background(color?: unknown) {
    if (!arguments.length) return super.background();
    return super.background(safeColor(color));
  }
}

/**
 * Keep cursor updates scoped to `root` and clear any value outside
 * `CHART_CURSORS` after Vega's own `setCursor` writer runs. Registering via
 * `view.add(..., { cursor })` after `new vega.View(...)` guarantees a strictly
 * higher dataflow rank than `initializeCursor`'s writer (unlike
 * `addSignalListener`, which shares the signal's rank and runs before it).
 */
export function installCursorGuard(view: vega.View, root: HTMLElement) {
  view.globalCursor(false);
  const internal = view as vega.View & {
    _signals?: Record<string, unknown>;
    add: (op: unknown, update: () => void, params: Record<string, unknown>) => unknown;
  };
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

function clampTooltipText(text: string) {
  return text.length > TOOLTIP_TEXT_MAX ? `${text.slice(0, TOOLTIP_TEXT_MAX - 1)}…` : text;
}

function tooltipCellText(item: unknown): string {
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

export type TooltipContent = Pick<OutputTooltip, "title" | "text" | "rows">;

/**
 * Extract bounded, plain-text tooltip content from a Vega datum/value.
 * Returns `null` when nothing should be displayed.
 */
export function buildTooltipContent(value: unknown): TooltipContent | null {
  if (value == null || value === "") return null;
  if (typeof value !== "object" || value instanceof Date || Array.isArray(value)) {
    const text = tooltipCellText(value);
    return text ? { text } : null;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record);
  if (!entries.length) return null;
  const rawTitle = Object.hasOwn(record, "title") ? record.title : undefined;
  const title = rawTitle != null ? tooltipCellText(rawTitle) : undefined;
  const rawRows = entries.filter(([key, cell]) => key !== "title" && cell !== undefined);
  const rows: OutputTooltipRow[] = [];
  if (rawRows.length) {
    const shown = Math.min(rawRows.length, TOOLTIP_ROWS_MAX);
    for (let i = 0; i < shown; i++) {
      const [key, cell] = rawRows[i];
      rows.push({ key: clampTooltipText(key), value: tooltipCellText(cell) });
    }
    if (rawRows.length > TOOLTIP_ROWS_MAX) {
      rows.push({ key: "…", value: "more fields" });
    }
  }
  if (!title && !rows.length) return null;
  return {
    ...(title !== undefined && { title }),
    ...(rows.length > 0 && { rows }),
  };
}

/**
 * Text-only tooltip formatter: escapes all keys and values into a bounded
 * table and never emits `<img>` for an `image` field.
 */
export function formatSafeTooltip(value: unknown, sanitize: (text: string) => string): string {
  const content = buildTooltipContent(value);
  if (!content) return "";
  if (content.text !== undefined) return sanitize(content.text);
  let html = content.title !== undefined ? `<h2>${sanitize(content.title)}</h2>` : "";
  if (content.rows?.length) {
    html += "<table>";
    for (const row of content.rows) {
      html += `<tr><td class="key">${sanitize(row.key)}:</td><td class="value">${sanitize(row.value)}</td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

/**
 * Whether `autosize` names its own type: a string, or an object with
 * `type`. An object with only options (`resize`, `contains`) does not.
 */
const namesAutosizeType = (autosize: unknown): boolean => {
  if (typeof autosize === "string") return true;
  if (autosize == null || typeof autosize !== "object") return false;
  const record = autosize as { type?: unknown };
  return record.type !== undefined;
};

const DISCRETE_SCALE_TYPES = new Set(["band", "point", "ordinal"]);

function hasTruncatedAxisDomain(compiled: vega.Spec): boolean {
  if (!Array.isArray(compiled.scales)) return false;
  return compiled.scales.some((scale) => {
    if (!scale || typeof scale !== "object") return false;
    const s = scale as unknown as Record<string, unknown>;
    if (s.name !== "x" && s.name !== "y") return false;
    if (typeof s.type === "string" && DISCRETE_SCALE_TYPES.has(s.type)) return false;
    return (
      Array.isArray(s.domain) ||
      (typeof s.domain === "object" && s.domain !== null && "signal" in s.domain) ||
      s.domainMin !== undefined ||
      s.domainMax !== undefined ||
      s.domainRaw !== undefined
    );
  });
}

function isStackGroupMark(mark: Record<string, unknown>): boolean {
  if (mark.type !== "group") return false;
  const from = mark.from;
  if (!from || typeof from !== "object") return false;
  const facet = (from as { facet?: unknown }).facet;
  if (!facet || typeof facet !== "object") return false;
  const name = (facet as { name?: unknown }).name;
  return typeof name === "string" && name.startsWith("stack_group_");
}

/**
 * Clip non-text data marks to the `[0, width] x [0, height]` plot area when an
 * x or y quantitative/temporal scale specifies an explicit or bounded domain.
 * Prevents unclipped bars (including Vega-Lite's `cornerRadiusEnd` stack
 * groups) and lines from overflowing the plot bounds and collapsing `fit-x`
 * autosize to a zero-width off-canvas SVG.
 */
function clipTruncatedMarks(compiled: vega.Spec): vega.Spec {
  if (!hasTruncatedAxisDomain(compiled) || !Array.isArray(compiled.marks)) return compiled;
  let changed = false;
  const marks = compiled.marks.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const mark = entry as unknown as Record<string, unknown>;
    if (mark.type === "text") return entry;
    if (
      typeof mark.name === "string" &&
      (mark.name.endsWith("_brush") || mark.name.endsWith("_brush_bg"))
    ) {
      return entry;
    }
    if (isStackGroupMark(mark)) {
      changed = true;
      return {
        type: "group",
        clip: true,
        encode: {
          update: {
            x: { value: 0 },
            y: { value: 0 },
            width: { signal: "width" },
            height: { signal: "height" },
          },
        },
        marks: [entry],
      } as vega.Mark;
    }
    if (mark.clip === undefined) {
      changed = true;
      return { ...entry, clip: true } as vega.Mark;
    }
    return entry;
  });
  return changed ? { ...compiled, marks } : compiled;
}

function autosizeTypeOf(autosize: unknown): string | null {
  if (typeof autosize === "string") return autosize;
  if (autosize && typeof autosize === "object") {
    const type = (autosize as { type?: unknown }).type;
    return typeof type === "string" ? type : null;
  }
  return null;
}

/**
 * Fail fast when `fit` / `fit-x` / `fit-y` autosize collapses the plot area to
 * zero dimensions so blank off-canvas charts never report `ready`.
 */
export function checkLayoutCollapse(compiled: vega.Spec, view: vega.View): void {
  const mode = autosizeTypeOf(compiled.autosize);
  if ((mode === "fit" || mode === "fit-x") && view.width() <= 0) {
    throw new Error(
      "Chart plot area collapsed to 0px width; axes, legends, or marks exceed the available width.",
    );
  }
  if ((mode === "fit" || mode === "fit-y") && view.height() <= 0) {
    throw new Error(
      "Chart plot area collapsed to 0px height; axes, legends, or marks exceed the available height.",
    );
  }
}

function createCapturingLogger(): {
  logger: vega.LoggerInterface;
  takeError: () => Error | null;
} {
  const base = vega.logger(vega.Warn);
  let captured: Error | null = null;
  let capturing = true;
  const logger: vega.LoggerInterface = {
    level(this: vega.LoggerInterface, level?: number) {
      if (level === undefined) return base.level();
      base.level(level);
      return this;
    },
    error(this: vega.LoggerInterface, ...args: readonly unknown[]) {
      // Retain only the first error during draw; subsequent errors are cascade.
      if (capturing && !captured) {
        const firstErr = args.find((arg): arg is Error => arg instanceof Error);
        const message = firstErr
          ? firstErr.message
          : args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" ");
        captured = firstErr ?? new Error(message || "Chart runtime error");
      }
      base.error(...args);
      return this;
    },
    warn(this: vega.LoggerInterface, ...args: readonly unknown[]) {
      base.warn(...args);
      return this;
    },
    info(this: vega.LoggerInterface, ...args: readonly unknown[]) {
      base.info(...args);
      return this;
    },
    debug(this: vega.LoggerInterface, ...args: readonly unknown[]) {
      base.debug(...args);
      return this;
    },
  };
  return {
    logger,
    takeError() {
      capturing = false;
      const error = captured;
      captured = null;
      return error;
    },
  };
}

// Vega-Lite 6.5 groups rounded stacks by a generated bin end. Pre-binned
// data supplies its own end field (x2/y2), so that group can have zero
// width or height. Any nonzero radius triggers this path, including an
// explicit mark radius. Limit the override to pre-binned bars at render time.
const squareCorners = {
  cornerRadiusEnd: 0,
  cornerRadius: 0,
  cornerRadiusTopLeft: 0,
  cornerRadiusTopRight: 0,
  cornerRadiusBottomLeft: 0,
  cornerRadiusBottomRight: 0,
};
type BinChannels = Partial<Record<"x" | "y", { bin?: unknown }>>;

function squarePrebinnedBars(
  view: Record<string, unknown>,
  inherited: BinChannels = {},
): Record<string, unknown> {
  const encoding = { ...inherited, ...(view.encoding as BinChannels) };
  const mark =
    typeof view.mark === "string"
      ? { type: view.mark }
      : (view.mark as { type?: unknown } | undefined);
  if (mark?.type === "bar") {
    for (const bin of [encoding.x?.bin, encoding.y?.bin]) {
      if (
        bin === "binned" ||
        (bin && typeof bin === "object" && "binned" in bin && bin.binned === true)
      ) {
        return { ...view, mark: { ...mark, ...squareCorners } };
      }
    }
  }
  for (const key of ["layer", "concat", "hconcat", "vconcat"]) {
    const children = view[key];
    if (Array.isArray(children)) {
      return {
        ...view,
        [key]: children.map((child) => squarePrebinnedBars(child, key === "layer" ? encoding : {})),
      };
    }
  }
  if (view.spec && typeof view.spec === "object") {
    return { ...view, spec: squarePrebinnedBars(view.spec as Record<string, unknown>) };
  }
  return view;
}

/**
 * Compile `spec` for a frame `width` px wide. A single or layered chart
 * with a numeric width fits it with its axes and labels inside (`fit-x`); one
 * whose width comes from a step fits its height instead. Only a spec's own
 * width can make it wider than the frame. A spec's `autosize` that names a
 * type is the spec's; one with only options keeps them under the frame's
 * type. A padding the spec or its config sets is the spec's.
 */
export function compileChart(
  spec: Record<string, unknown>,
  width: number,
  config: vl.Config | ReturnType<typeof themeConfig>,
): vega.Spec {
  const sized = sizedSpec(squarePrebinnedBars(spec), width) as unknown as vl.TopLevelSpec;
  // Vega-Lite accepts null for a transparent background at runtime.
  const compiled = vl.compile(sized, { config: config as vl.Config }).spec;
  if (isComposite(spec)) return sanitizeBindings(compiled);
  const clipped = clipTruncatedMarks(compiled);
  if (namesAutosizeType(spec.autosize)) return sanitizeBindings(clipped);
  const type =
    typeof clipped.width === "number"
      ? "fit-x"
      : typeof clipped.height === "number"
        ? "fit-y"
        : "pad";
  const options =
    typeof spec.autosize === "object" && spec.autosize
      ? (spec.autosize as Record<string, unknown>)
      : {};
  const specConfig =
    spec.config && typeof spec.config === "object"
      ? (spec.config as { padding?: unknown })
      : undefined;
  const ownPadding = spec.padding !== undefined || specConfig?.padding !== undefined;
  const merged: vega.Spec = {
    ...clipped,
    autosize: { ...options, type, contains: "padding" },
    ...(!ownPadding && { padding: FRAME_PADDING }),
  };
  return sanitizeBindings(merged);
}

function resolveTheme(
  doc: Document,
  context: Readonly<OutputHostContext> | null | undefined,
): ChartTheme {
  const dark = context?.theme === "dark";
  const vars = context?.styles?.variables ?? {};
  const computed = doc.defaultView?.getComputedStyle?.(doc.documentElement);

  const token = (name: string, fallback: string) =>
    vars[name]?.trim() || computed?.getPropertyValue(name)?.trim() || fallback;
  // Filter color tokens through safeColor so CSS expressions like color-mix()
  // from @nteract/output-frame's fallback stylesheet fall back to hex defaults
  // instead of being stripped to null by PagesSVGRenderer.

  const colorToken = (name: string, fallback: string) =>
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

export function themeConfig(
  theme: ChartTheme,
  limits: ChartTextLimits = {},
): Omit<vl.Config, "background"> & { background: null } {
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
    rule: { color: theme.muted },
    text: { fill: theme.text },
  };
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
  border-radius: var(--radius-sm, 6px);
  background: var(--popover, var(--card, var(--background)));
  color: var(--popover-foreground, var(--card-foreground, var(--foreground)));
  box-shadow: var(--shadow-popover, 0 4px 16px rgb(0 0 0 / 12%));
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

function ensureStyles(doc: Document) {
  if (doc.querySelector("style[data-pages-vega]")) return;
  const style = doc.createElement("style");
  style.setAttribute("data-pages-vega", "");
  style.textContent = FRAME_CSS;
  doc.head.append(style);
}

/**
 * Normalize BigInt values so Vega arithmetic and formatting never throw.
 */
function normalizeRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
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
    const copy: Record<string, unknown> = {};
    for (const key in row) {
      const value = row[key];
      copy[key] = typeof value === "bigint" ? Number(value) : value;
    }
    return copy;
  });
}

async function readDataset(
  file: FileObject | null | undefined,
): Promise<Record<string, unknown>[]> {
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
export function mountVegaChart(
  spec: Record<string, unknown>,
  datasetBindings: readonly (string | readonly [string, string])[] = [],
): (props: VegaFrameRenderProps) => Promise<(() => void) | undefined> {
  const bindings: readonly (readonly [string, string])[] = datasetBindings.map((entry) =>
    typeof entry === "string" ? ([entry, entry] as const) : entry,
  );
  return async function render({ model, el, signal, host }) {
    const doc = el.ownerDocument;
    ensureStyles(doc);
    const root = doc.createElement("div");
    root.className = "pages-vega-root";
    el.replaceChildren(root);

    const datasets: Map<string, Record<string, unknown>[]> = new Map();
    const loadAll = async () => {
      await Promise.all(
        bindings.map(async ([name, key]) => {
          const file = model.get(key) as FileObject | null | undefined;
          const rows = await readDataset(file);
          datasets.set(name, rows);
        }),
      );
    };
    await loadAll();
    if (signal.aborted) return;

    let currentView: vega.View | null = null;
    let drawing = false;
    // The layout width, rounded down: `clientWidth` rounds a fractional
    // column up, a fraction of a pixel wider than the frame.
    let currentWidth = Math.max(
      MIN_WIDTH,
      Math.floor(el.getBoundingClientRect().width || el.clientWidth || 640),
    );
    let currentContext = host.getContext();
    let generation = 0;

    const clearHostTooltip = () => host.setTooltip?.(null);
    if (typeof host.setTooltip === "function") {
      root.addEventListener("pointerleave", clearHostTooltip, { signal });
    }

    const disposeView = () => {
      clearHostTooltip();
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
            const record = p as { name?: unknown };
            return record.name;
          })
          .filter((name) => typeof name === "string")
      : [];

    const lastParams: Map<string, unknown> = new Map();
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
      const hostSetTooltip = typeof host.setTooltip === "function" ? host.setTooltip : null;
      const tooltipHandler = hostSetTooltip
        ? (_handler: unknown, event: MouseEvent, _item: unknown, value: unknown) => {
            const content = buildTooltipContent(value);
            if (!content) {
              hostSetTooltip(null);
              return;
            }
            hostSetTooltip({
              x: event.clientX,
              y: event.clientY,
              ...content,
            });
          }
        : new Handler({
            theme: "pages",
            disableDefaultStyle: true,
            formatTooltip: formatSafeTooltip,
          }).call;
      disposeView();
      root.replaceChildren();
      const runtimeLogger = createCapturingLogger();
      const view = new vega.View(runtime, {
        expr: expressionInterpreter,
        loader: deniedLoader,
        logger: runtimeLogger.logger,
        renderer: PAGES_SVG_RENDERER as vega.Renderers,
        container: root,
        hover: true,
        tooltip: tooltipHandler,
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
        if (!signal.aborted && token === generation) {
          const runtimeError = runtimeLogger.takeError();
          if (runtimeError) throw runtimeError;
          checkLayoutCollapse(compiled, view);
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

        const blob: Blob | null = await new Promise((resolve) =>
          canvas.toBlob(resolve, "image/png"),
        );
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const width = Math.round(canvas.width / safeScale) || 1;
        const height = Math.round(canvas.height / safeScale) || 1;
        return { bytes, width, height };
      } catch {
        return null;
      }
    });

    const updateSeq: Map<string, number> = new Map();
    for (const [name, key] of bindings) {
      model.on(`change:${key}`, () => {
        const seq = (updateSeq.get(key) ?? 0) + 1;
        updateSeq.set(key, seq);
        const file = model.get(key) as FileObject | null | undefined;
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
