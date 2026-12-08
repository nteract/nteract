// The render report's element id and bounds (shared/render-report.ts), in a
// module of their own. The app shell writes a failed report with them
// (viewer/render-route.ts `renderFailed`) and loads on every route, so it
// imports this module and not the report's reader and writer, which stay
// with the code that loads when a render page or the worker needs them.

/** The id of the report's script element. */
export const RENDER_REPORT_ID = "pages-render-report";

/**
 * The report's bounds. The writers cut every field to them, so the reader
 * refuses nothing a render page writes, and a hostile page cannot make the
 * worker hold a large report. `reportWithinLimits` cuts the widget list, the
 * ids and the messages when render-page.ts writes the report, and
 * render-route.ts `renderFailed` cuts its own strings. widget-report.ts
 * `renderWidgets` cuts only widget messages and leaves the widget list whole,
 * because the settle watch reads that list. The largest
 * report these limits allow, with every character escaped to six, is about
 * 2,850,000 characters of JSON; `text` sits above it.
 */
export const RENDER_REPORT_LIMITS = {
  /** Characters of JSON in the report element. */
  text: 4 * 1024 * 1024,
  /** Widgets, the first in document order kept. */
  widgets: 1000,
  /** A Page, view, widget id or error code. */
  id: 256,
  /** An error's message. */
  message: 2000,
  /** A widget's message, a view's caption included. */
  widgetMessage: 200,
} as const;
