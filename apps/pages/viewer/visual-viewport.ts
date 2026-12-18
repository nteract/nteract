// The visible part of the page on a phone. iOS keeps the layout viewport full
// height while the keyboard is up and scrolls a smaller visual viewport inside
// it, so fixed and sticky elements fall behind the keyboard or off the top.
// Pages publishes the visual viewport's edges as CSS variables; the mobile
// formatting bar sits on --vv-bottom, the header follows --vv-top, and menus
// above the bar cap their height with --vv-height.
//
// The bars follow the visual viewport while something covers its bottom or
// the Page is zoomed. At scale 1 with nothing editable focused, browser
// toolbars collapsing and growing, rubber-band overscroll and stale offsets
// all change the visual viewport while the Page scrolls, and the browser
// already keeps fixed and sticky elements on screen for those on its
// compositor. Following them from script would move the bars a frame or more
// behind the scroll, which reads as a jiggle, so the insets stay at zero then.
import {
  animationFrameScheduler,
  asyncScheduler,
  auditTime,
  EMPTY,
  filter,
  fromEvent,
  map,
  merge,
  Observable,
  scan,
  startWith,
  switchMap,
  timer,
  type SchedulerLike,
} from "rxjs";

export type VisualViewportMetrics = { offsetTop?: number; height?: number; scale?: number };
export type ViewportInsets = { top: number; bottom: number; keyboard: number; height: number };
export type EditableElementLike = {
  isContentEditable?: boolean;
  tagName?: string;
  matches?: (selector: string) => boolean;
};
export type ViewportRootLike = {
  clientHeight: number;
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): unknown;
  };
};
export type ViewportWindowLike = {
  visualViewport?: (VisualViewportMetrics & EventTarget) | null;
  document?: {
    documentElement: ViewportRootLike;
    activeElement?: EditableElementLike | null;
    addEventListener: EventTarget["addEventListener"];
    removeEventListener: EventTarget["removeEventListener"];
  } | null;
};

import { MOBILE_EDITOR_QUERY } from "./mobile-query.ts";
export { MOBILE_EDITOR_QUERY };

/** The least a software keyboard covers, in CSS pixels. Browser toolbars
 * change the visible height by less; a phone keyboard, even without its
 * accessory row, covers more than 200px. */
export const KEYBOARD_MIN_HEIGHT = 120;

/** How far from 1 the visual viewport's scale may drift before the Page
 * counts as pinch-zoomed. Browsers report scales like 1.0000001 unzoomed. */
export const ZOOM_EPSILON = 0.01;

const finite = (...values: unknown[]) => values.every(Number.isFinite);

/**
 * Where the bars go for one visual viewport measurement, in CSS pixels.
 * `keyboard` is how much of the layout viewport the keyboard covers; it holds
 * still while iOS pans the visual viewport, unlike `top` and `bottom`, which
 * are the visual viewport's distance from the layout viewport's edges.
 *
 * The bars follow the visual viewport when the Page is zoomed, when a
 * software keyboard covers at least KEYBOARD_MIN_HEIGHT, or, while `editing`
 * (an editable element has focus), when anything covers the bottom at all: a
 * hardware keyboard's shortcut strip is shorter than any software keyboard.
 * Otherwise all four are zero and `height` is the layout height.
 */
export function viewportInsets({
  visualViewport,
  layoutHeight,
  editing = false,
}: {
  visualViewport?: VisualViewportMetrics | null;
  layoutHeight: number;
  editing?: boolean;
}): ViewportInsets {
  const offsetTop = visualViewport?.offsetTop;
  const height = visualViewport?.height;
  const rawScale = visualViewport?.scale;
  const scale = typeof rawScale === "number" && Number.isFinite(rawScale) ? rawScale : 1;
  const docked = {
    top: 0,
    bottom: 0,
    keyboard: 0,
    height: finite(layoutHeight) && layoutHeight > 0 ? layoutHeight : 0,
  };
  if (
    typeof offsetTop !== "number" ||
    typeof height !== "number" ||
    !finite(offsetTop, height, layoutHeight) ||
    height <= 0 ||
    layoutHeight <= 0 ||
    scale <= 0
  )
    return docked;
  const zoomed = Math.abs(scale - 1) > ZOOM_EPSILON;
  // Pinch zoom shrinks the visual viewport by the scale; only a keyboard
  // leaves part of the layout viewport uncovered at scale.
  const keyboard = Math.max(0, Math.round(layoutHeight - height * scale));
  const follow = zoomed || keyboard >= KEYBOARD_MIN_HEIGHT || (editing && keyboard > 0);
  if (!follow) return docked;
  // Round the top and height, and derive the bottom from them, so the header
  // and the bar stay exactly one visual viewport apart while iOS pans.
  const top = Math.max(0, Math.round(offsetTop));
  const visible = Math.round(Math.min(height, layoutHeight));
  return {
    top,
    bottom: Math.max(0, Math.round(layoutHeight) - top - visible),
    keyboard,
    height: visible,
  };
}

/**
 * Where the phone's Page shell goes (formatting-toolbar.css, "The phone
 * shell"): the part of the screen a reader can see, so the Page's scroll box
 * ends at the keyboard and the browser has nothing to pan. It follows the
 * visual viewport's top only while a keyboard covers the screen; a stale
 * offset from a collapsing toolbar isn't worth a move. Pinch zoom is the
 * exception. A zoomed reader moves around the whole Page, so the shell keeps
 * the full layout height and stays at the top.
 */
export function pageShell({
  visualViewport,
  layoutHeight,
}: {
  visualViewport?: VisualViewportMetrics | null;
  layoutHeight: number;
}): { top: number; height: number } {
  const full = { top: 0, height: finite(layoutHeight) && layoutHeight > 0 ? layoutHeight : 0 };
  const offsetTop = visualViewport?.offsetTop;
  const height = visualViewport?.height;
  const scale = visualViewport?.scale ?? 1;
  if (typeof offsetTop !== "number" || typeof height !== "number") return full;
  if (!finite(offsetTop, height, scale) || height <= 0) return full;
  if (Math.abs(scale - 1) > ZOOM_EPSILON) return full;
  const visible = full.height ? Math.min(height, full.height) : height;
  const covered = full.height - visible >= KEYBOARD_MIN_HEIGHT;
  return { top: covered ? Math.max(0, Math.round(offsetTop)) : 0, height: Math.round(visible) };
}

const rulers = new WeakMap<object, { getBoundingClientRect(): { height: number } }>();

/**
 * The height `position: fixed` elements are laid out in: what the bars'
 * `bottom: 0` is measured from. A hidden fixed element reports it. The root's
 * clientHeight is not it: Chrome on iOS keeps the root at the height with its
 * toolbars showing while fixed elements get the taller area without them, and
 * a bar placed from the root's height then sits that much too low, behind the
 * keyboard. `fallback` serves where there's no document to measure in.
 */
export function fixedLayoutHeight(doc: object | null | undefined, fallback: number): number {
  const page = doc as Partial<Pick<Document, "createElement" | "body">> | null | undefined;
  if (!page?.createElement || !page.body) return fallback;
  let ruler = rulers.get(page);
  if (!ruler) {
    const element = page.createElement("div");
    element.setAttribute("aria-hidden", "true");
    element.style.cssText =
      "position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1";
    page.body.append(element);
    rulers.set(page, (ruler = element));
  }
  const height = ruler.getBoundingClientRect().height;
  return height > 0 ? height : fallback;
}

const NOT_TYPED_INTO =
  "[type=button], [type=checkbox], [type=color], [type=file], [type=image], [type=radio], [type=range], [type=reset], [type=submit]";

/**
 * Whether focusing `element` can bring up a keyboard or picker: editable
 * content, a text field or a select.
 */
export function isEditable(element: EditableElementLike | null | undefined): boolean {
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && !element.matches?.(NOT_TYPED_INTO);
}

/**
 * Keep the `--vv-*` variables on `root` current. Returns a stop function.
 */
export function trackVisualViewport(
  win: ViewportWindowLike = window,
  root: ViewportRootLike = win.document?.documentElement as ViewportRootLike,
): () => void {
  const viewport = win.visualViewport;
  const doc = win.document;

  const published: Map<string, string> = new Map();

  const set = (name: string, value: string) => {
    if (published.get(name) === value) return;
    published.set(name, value);
    root.style.setProperty(name, value);
  };
  const apply = () => {
    const layoutHeight = fixedLayoutHeight(doc, root.clientHeight);
    const { top, bottom, keyboard, height } = viewportInsets({
      visualViewport: viewport,
      layoutHeight,
      editing: isEditable(doc?.activeElement),
    });
    if (viewport) {
      const shell = pageShell({ visualViewport: viewport, layoutHeight });
      set("--page-shell-top", `${shell.top}px`);
      if (shell.height) set("--page-shell-height", `${shell.height}px`);
    }
    set("--vv-top", `${top}px`);
    set("--vv-bottom", `${bottom}px`);
    set("--vv-keyboard", `${keyboard}px`);
    // Without a visual viewport nothing would keep this current, so leave it
    // unset and let CSS fall back to 100dvh.
    if (viewport && height) set("--vv-height", `${height}px`);
  };
  apply();
  if (!viewport) return () => {};
  // Focus changes which insets count, so they re-measure too. focusout runs
  // before the next element has focus; the frame audit reads it after.
  const focus = doc?.addEventListener
    ? [fromEvent(doc, "focusin"), fromEvent(doc, "focusout")]
    : [];
  const subscription = merge(fromEvent(viewport, "resize"), fromEvent(viewport, "scroll"), ...focus)
    .pipe(auditTime(0, animationFrameScheduler))
    .subscribe(apply);
  return () => {
    subscription.unsubscribe();
    for (const name of [
      "--vv-top",
      "--vv-bottom",
      "--vv-keyboard",
      "--vv-height",
      "--page-shell-top",
      "--page-shell-height",
    ])
      root.style.removeProperty(name);
  };
}

/** How long the visible area must hold still before the caret is scrolled.
 * For 100ms after a touch, Wordgard places the caret from the finger's spot on
 * screen, so a scroll inside that time would move the caret to another line. */
export const CARET_SETTLE_MS = 150;

/** `settling` waits for the visible area to hold still; the other two name
 * what the last settled or measured keyboard was. */
export type CaretPhase = "settling" | "keyboard-closed" | "keyboard-open";
export type CaretEvent = { type: "measured" | "settled"; keyboard: number };

/**
 * The next phase once the visible area changes or holds still. Only a keyboard
 * opening starts another wait: browser toolbars, panning and a suggestions row
 * change the visible area while someone scrolls away from the caret on purpose.
 */
export function caretPhase(phase: CaretPhase, { type, keyboard }: CaretEvent): CaretPhase {
  const open = keyboard >= KEYBOARD_MIN_HEIGHT;
  if (phase === "settling")
    return type === "measured" ? "settling" : open ? "keyboard-open" : "keyboard-closed";
  if (!open) return "keyboard-closed";
  if (phase === "keyboard-open") return "keyboard-open";
  // A keyboard that opened: wait for it to hold still. If this is already the
  // end of a wait, which first measured it closed, it has.
  return type === "measured" ? "settling" : "keyboard-open";
}

/**
 * Emits each time the caret may have come to rest behind the formatting bar:
 * once the bar has just appeared (on subscribe), and again after a keyboard
 * opens under it. Each waits for the visible area to hold still.
 */
export function caretCovered(
  win: ViewportWindowLike = window,
  scheduler: SchedulerLike = asyncScheduler,
): Observable<void> {
  const viewport = win.visualViewport;
  const root = win.document?.documentElement;
  const keyboard = () =>
    viewport && root
      ? viewportInsets({
          visualViewport: viewport,
          layoutHeight: fixedLayoutHeight(win.document, root.clientHeight),
          editing: true,
        }).keyboard
      : 0;
  const changes = viewport
    ? merge(fromEvent(viewport, "resize"), fromEvent(viewport, "scroll"))
    : EMPTY;
  return changes.pipe(
    startWith(null),
    switchMap(() =>
      timer(CARET_SETTLE_MS, scheduler).pipe(
        map((): CaretEvent => ({ type: "settled", keyboard: keyboard() })),
        startWith<CaretEvent>({ type: "measured", keyboard: keyboard() }),
      ),
    ),
    scan(
      ({ phase }, event) => {
        const next = caretPhase(phase, event);
        return {
          phase: next,
          settled:
            (phase === "settling" && next !== "settling") ||
            (phase === "keyboard-closed" && next === "keyboard-open"),
        };
      },
      { phase: "settling" as CaretPhase, settled: false },
    ),
    filter(({ settled }) => settled),
    map(() => undefined),
  );
}
