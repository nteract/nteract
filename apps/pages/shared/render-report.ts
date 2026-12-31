// The render report (docs/adr/pages-render-links.md, Decision 4): the JSON the
// render page writes into `script#pages-render-report` when it settles or
// fails, and the worker reads back out of the page a server browser returns.
// The render page (viewer/render-page.ts, viewer/render-route.ts) writes it;
// the renderer client (worker/renderer.ts) reads it with `renderReportIn`.
//
// The reader trusts nothing it is handed: the document came back from a
// browser that drew a Page, and a Page's content is not the host's. It takes
// exactly the shape the writers write, within RENDER_REPORT_LIMITS.
import { RENDER_REPORT_ID, RENDER_REPORT_LIMITS } from "./render-report-limits.ts";

export { RENDER_REPORT_ID, RENDER_REPORT_LIMITS };

export type RenderTheme = "light" | "dark";
export type RenderError = { code: string; message: string };
export type WidgetKind = "view" | "dataframe" | "diagram" | "image" | "component";
export type WidgetState = "drawn" | "failed" | "blocked" | "waiting";
/** One widget as a render page reports it: `height` in CSS pixels. */
export type RenderWidget = {
  kind: WidgetKind;
  id: string;
  state: WidgetState;
  message: string;
  height: number;
};
export type RenderReport = {
  version: 1;
  state: "settled" | "failed";
  page_id: string;
  view_id: string | null;
  theme: RenderTheme;
  error: RenderError | null;
  widgets: RenderWidget[];
  /** The scrolling element's size in CSS pixels: the viewport a screenshot
   * of the whole page wants, since a frame below the viewport may not
   * paint. */
  document: { width: number; height: number };
};

/**
 * Matches the root element once the render page has ended, settled or
 * failed. Only the render page's own code sets the root's
 * `data-render-state` (render-page.ts, and render-route.ts `renderFailed`).
 * It sets `settled` only after the report is written. It sets `failed` after
 * it tries to write the report, whether or not that worked, so a failed page
 * may hold no report of its own. An element id is no such signal: a Page's
 * content can also put one in the document.
 */
export const RENDER_ENDED_SELECTOR =
  'html[data-render-state="settled"], html[data-render-state="failed"]';

const REPORT_KEYS = [
  "version",
  "state",
  "page_id",
  "view_id",
  "theme",
  "error",
  "widgets",
  "document",
] as const;
const WIDGET_KEYS = ["kind", "id", "state", "message", "height"] as const;
const WIDGET_KINDS: readonly unknown[] = [
  "view",
  "dataframe",
  "diagram",
  "image",
  "component",
] satisfies WidgetKind[];
const WIDGET_STATES: readonly unknown[] = [
  "drawn",
  "failed",
  "blocked",
  "waiting",
] satisfies WidgetState[];

type Fields = Record<string, unknown>;

/** A plain object with exactly `keys`. */
function exactly(value: unknown, keys: readonly string[]): value is Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

const size = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function widget(value: unknown): RenderWidget | null {
  if (!exactly(value, WIDGET_KEYS)) return null;
  const { kind, id, state, message, height } = value;
  if (
    !WIDGET_KINDS.includes(kind) ||
    !boundedString(id, RENDER_REPORT_LIMITS.id) ||
    !WIDGET_STATES.includes(state) ||
    !boundedString(message, RENDER_REPORT_LIMITS.widgetMessage) ||
    !size(height)
  )
    return null;
  return { kind: kind as WidgetKind, id, state: state as WidgetState, message, height };
}

function renderError(value: unknown): RenderError | null | undefined {
  if (value === null) return null;
  if (!exactly(value, ["code", "message"])) return undefined;
  const { code, message } = value;
  if (
    !boundedString(code, RENDER_REPORT_LIMITS.id) ||
    !boundedString(message, RENDER_REPORT_LIMITS.message)
  )
    return undefined;
  return { code, message };
}

/**
 * `value` as a render report, or null unless it has exactly the shape the
 * render page writes, within RENDER_REPORT_LIMITS. Returns a fresh object
 * that shares nothing with `value`.
 */
export function parseRenderReport(value: unknown): RenderReport | null {
  if (!exactly(value, REPORT_KEYS)) return null;
  const { version, state, page_id, view_id, theme, document } = value;
  if (version !== 1) return null;
  if (state !== "settled" && state !== "failed") return null;
  if (!boundedString(page_id, RENDER_REPORT_LIMITS.id)) return null;
  if (view_id !== null && !boundedString(view_id, RENDER_REPORT_LIMITS.id)) return null;
  if (theme !== "light" && theme !== "dark") return null;
  const error = renderError(value.error);
  // A failed report says why; a settled one carries no error.
  if (error === undefined || (state === "failed") !== (error !== null)) return null;
  if (!Array.isArray(value.widgets) || value.widgets.length > RENDER_REPORT_LIMITS.widgets)
    return null;
  const widgets: RenderWidget[] = [];
  for (const entry of value.widgets) {
    const read = widget(entry);
    if (!read) return null;
    widgets.push(read);
  }
  if (!exactly(document, ["width", "height"]) || !size(document.width) || !size(document.height))
    return null;
  return {
    version,
    state,
    page_id,
    view_id,
    theme,
    error,
    widgets,
    document: { width: document.width, height: document.height },
  };
}

/**
 * `report` cut to RENDER_REPORT_LIMITS: each string to its limit and the
 * widgets to the first `widgets`. A report already within them comes back
 * equal.
 */
export function reportWithinLimits(report: RenderReport): RenderReport {
  const { id, message, widgetMessage, widgets } = RENDER_REPORT_LIMITS;
  return {
    ...report,
    page_id: report.page_id.slice(0, id),
    view_id: report.view_id === null ? null : report.view_id.slice(0, id),
    error: report.error && {
      code: report.error.code.slice(0, id),
      message: report.error.message.slice(0, message),
    },
    widgets: report.widgets.slice(0, widgets).map((widget) => ({
      ...widget,
      id: widget.id.slice(0, id),
      message: widget.message.slice(0, widgetMessage),
    })),
  };
}

/** The report's start tag in each attribute order a writer may produce. */
const REPORT_TAGS = [
  `<script type="application/json" id="${RENDER_REPORT_ID}">`,
  `<script id="${RENDER_REPORT_ID}" type="application/json">`,
];
const REPORT_END = "</script>";

/**
 * The render report in `html`, a serialized document, or null.
 *
 * The render page appends the report as the body's last element, after
 * everything a Page's content draws, with the start tag exactly
 * `<script type="application/json" id="pages-render-report">`. A DOM
 * serializer escapes text and attribute values, so that exact string in a
 * serialized document is either a real start tag or sits in raw text: a
 * style or script element's text, or a comment. The reader takes the last
 * occurrence of the tag, in either attribute order, so it reads the page's
 * own report even when a Page's content put the string earlier.
 *
 * The report's text runs to the next `</script>` and holds no `<`, since the
 * writers escape it. Null when there is no tag, no end tag after it, a `<`
 * in the text, text longer than RENDER_REPORT_LIMITS.text, or text that is
 * not a report (`parseRenderReport`).
 *
 * Finding a report does not show that it is the page's own: a Page's content
 * can forge an element the reader would take when the real one is missing,
 * and a failed page can end without its report, since the render page sets
 * the failed state whether or not the write worked. The renderer takes a
 * report only when its `state` equals the root's `data-render-state`
 * (`rootRenderState`), which only the render page sets. A forged report then
 * passes only as the state the page really ended in.
 */
export function renderReportIn(html: string): RenderReport | null {
  let start = -1;
  let from = -1;
  for (const tag of REPORT_TAGS) {
    const at = html.lastIndexOf(tag);
    if (at > start) {
      start = at;
      from = at + tag.length;
    }
  }
  if (start === -1) return null;
  const end = html.indexOf(REPORT_END, from);
  if (end === -1 || end - from > RENDER_REPORT_LIMITS.text) return null;
  const text = html.slice(from, end);
  if (text.includes("<")) return null;
  try {
    return parseRenderReport(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The most characters read for the root's start tag and what precedes it. */
const ROOT_TAG_MAX = 64 * 1024;
const SPACE = /[\t\n\f\r ]/;
/** What ends a tag name; an attribute name also ends at `=`. */
const TAG_NAME_END = /[\t\n\f\r />]/;
const NAME_END = /[\t\n\f\r />=]/;

/**
 * Where a comment whose text starts at `from` ends, just past its `>`, or -1
 * when it doesn't end. An HTML tokenizer ends `<!-->` and `<!--->` at once,
 * and ends a comment at the first `-->` or `--!>`.
 */
function commentEnd(html: string, from: number): number {
  if (html.startsWith(">", from)) return from + 1;
  if (html.startsWith("->", from)) return from + 2;
  for (let dashes = html.indexOf("--", from); dashes !== -1; ) {
    if (html[dashes + 2] === ">") return dashes + 3;
    if (html.startsWith("!>", dashes + 2)) return dashes + 4;
    dashes = html.indexOf("--", dashes + 1);
  }
  return -1;
}

/**
 * The value of `data-render-state` on the root `<html>` start tag of `html`,
 * a serialized document, or null when there is no such tag within
 * ROOT_TAG_MAX characters or it has no such attribute.
 *
 * Only whitespace, a doctype and comments may come before the root's start
 * tag, as a DOM serializer writes them; anything else there is no root tag,
 * so an `<html` inside a comment or later text is never read. Attributes are
 * taken in any order, their names in any case, their values double-quoted,
 * single-quoted or bare. The first `data-render-state` counts, as an HTML
 * parser keeps the first of a repeated attribute. Values are compared raw: an
 * end state has no character a serializer escapes.
 */
export function rootRenderState(html: string): string | null {
  const head = html.slice(0, ROOT_TAG_MAX);
  let at = 0;
  for (;;) {
    while (at < head.length && SPACE.test(head[at])) at += 1;
    if (head.startsWith("<!--", at)) {
      at = commentEnd(head, at + 4);
      if (at === -1) return null;
    } else if (head.slice(at, at + 9).toLowerCase() === "<!doctype") {
      const end = head.indexOf(">", at);
      if (end === -1) return null;
      at = end + 1;
    } else break;
  }
  if (head.slice(at, at + 5).toLowerCase() !== "<html" || !TAG_NAME_END.test(head[at + 5] ?? ""))
    return null;
  at += 5;
  let state: string | null = null;
  for (;;) {
    while (at < head.length && (SPACE.test(head[at]) || head[at] === "/")) at += 1;
    if (at >= head.length) return null;
    if (head[at] === ">") return state;
    const nameStart = at;
    // An attribute name runs to whitespace, `/`, `>` or `=`; a leading `=`
    // belongs to the name, as an HTML parser reads it.
    at += 1;
    while (at < head.length && !NAME_END.test(head[at])) at += 1;
    const name = head.slice(nameStart, at).toLowerCase();
    while (at < head.length && SPACE.test(head[at])) at += 1;
    let value = "";
    if (head[at] === "=") {
      at += 1;
      while (at < head.length && SPACE.test(head[at])) at += 1;
      const quote = head[at];
      if (quote === '"' || quote === "'") {
        const end = head.indexOf(quote, at + 1);
        if (end === -1) return null;
        value = head.slice(at + 1, end);
        at = end + 1;
      } else {
        const valueStart = at;
        while (at < head.length && !SPACE.test(head[at]) && head[at] !== ">") at += 1;
        value = head.slice(valueStart, at);
      }
    }
    if (name === "data-render-state" && state === null) state = value;
  }
}
