// Links to a Page's headings: the "#" beside a heading under the pointer
// copies its link, a fragment in the address scrolls to its heading once the
// Page has synced and drawn it, Back and Forward return to the entry's
// scroll position, and links in Page content to this app's
// Pages open in place instead of in a new tab.
//
// Anchors are computed from the document (model/heading-anchors.ts). The
// editor owns its DOM, so nothing here writes ids into it: a heading is
// found by its block and its ordinal among the block's headings.
import { useEffect, useRef, useState } from "react";
import {
  Observable,
  animationFrameScheduler,
  auditTime,
  distinctUntilChanged,
  filter,
  fromEvent,
  map,
  merge,
  of,
  switchMap,
  timer,
} from "rxjs";
import { Hash } from "lucide-react";
import { pageHeadingAnchors } from "../model/heading-anchors.ts";
import {
  anchorFragment,
  isPlainNavigation,
  readPageRoute,
  rememberScroll,
  writeRoute,
} from "../shared/routes.ts";
import {
  SEEK_MS,
  SETTLE_MS,
  headingElement,
  headingForAnchor,
  headingPosition,
  headingScrollActive,
  inAppLink,
} from "./heading-links.ts";
import { routeIdOf } from "./heading-scroll.ts";
import { pageScrollRange, pageScrollTop, scrollPageTo } from "./page-scroller.ts";
import { useStore } from "./store.ts";

export type HeadingScroll = import("./heading-scroll.ts").HeadingScroll;
export type HeadingScrollTarget = import("./heading-scroll.ts").HeadingScrollTarget;
export type HeadingScrollEvent = import("./heading-scroll.ts").HeadingScrollEvent;
export type InAppTargetRoute = Extract<
  import("../shared/routes.ts").PageRoute,
  { kind: "page" | "project" }
>;
export type HoveredHeading = { anchor: string; text: string; top: number; left: number };
export type HeadingAnchorsSession = {
  pageId?: string | null;
  doc?: import("../types/pages.d.ts").PageDoc | null;
};
export type HeadingAnchorsProps = {
  article: import("react").RefObject<Element | null>;
  session?: HeadingAnchorsSession | null;
  projectId?: string | null;
  scroll: HeadingScroll;
  onOpenRoute: (route: InAppTargetRoute, anchor: string | null) => void;
  onError?: (message: string) => void;
};

const BUTTON_SIZE = 24;
/** How long the "#" stays after the pointer leaves its heading's row. */
const HIDE_GRACE_MS = 150;
/** How often scrolling records the history entry's position. Browsers
 * throttle history.replaceState, so not on every scroll event. */
const SCROLL_RECORD_MS = 200;

const mutations = (element: Element): Observable<void> =>
  new Observable((subscriber) => {
    const observer = new MutationObserver(() => subscriber.next());
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  });

const resizes = (element: Element): Observable<void> =>
  new Observable((subscriber) => {
    const observer = new ResizeObserver(() => subscriber.next());
    observer.observe(element);
    return () => observer.disconnect();
  });

/**
 * Whether the document can scroll down to `y`.
 */
const reachable = (y: number): boolean => y <= 0 || pageScrollRange() >= y;

/**
 * `session` is the open Page's session; `projectId` the Project whose route
 * shows it, if any. `scroll` is the shell's HeadingScroll (heading-scroll.ts):
 * this reports its target drawn and runs its scrolls. `onOpenRoute(route,
 * anchor)` opens another Page or Project (readPageRoute's answer) with a
 * heading to show.
 */
export function HeadingAnchors({
  article,
  session,
  projectId,
  scroll: scroller,
  onOpenRoute,
  onError,
}: HeadingAnchorsProps) {
  const scroll = useStore(scroller.store);
  const [hovered, setHovered] = useState(null as HoveredHeading | null);
  const latest = useRef({ session, projectId, onOpenRoute, onError });
  latest.current = { session, projectId, onOpenRoute, onError };
  const pageId = session?.pageId ?? null;

  const anchorsNow = () => {
    const doc = latest.current.session?.doc;
    return doc ? pageHeadingAnchors(doc) : [];
  };

  const targetElement = (anchor: string) =>
    headingElement(article.current, headingForAnchor(anchorsNow(), anchor));
  /**
   * Whether `target` is drawn and can be scrolled to now.
   */
  const targetReady = (target: HeadingScrollTarget): boolean =>
    target.kind === "anchor"
      ? !!targetElement(target.anchor)
      : !!article.current?.querySelector("wg-content") && reachable(target.y);

  function dispatch(event: HeadingScrollEvent) {
    const effects = scroller.dispatch(event);
    const state = scroller.store.snapshot();
    for (const effect of effects) {
      if (effect !== "scroll" || !("target" in state) || !state.target) continue;
      if (state.target.kind === "anchor")
        targetElement(state.target.anchor)?.scrollIntoView({ block: "start" });
      else scrollPageTo(state.target.y);
    }
  }
  const located = () =>
    dispatch({
      type: "located",
      pageId: latest.current.session?.pageId ?? null,
      projectId: latest.current.projectId ?? null,
    });

  /** Whether the address now shows the open Page. */
  const addressShowsPage = () => {
    const route = readPageRoute(location.href);
    const current = latest.current;
    if (route.kind === "page") return route.pageId === current.session?.pageId;
    return route.kind === "project" && route.projectId === current.projectId;
  };
  /** The route id the address names, when it shows the open Page. */
  const shownRouteId = () => (addressShowsPage() ? routeIdOf(location.href) : null);
  const remember = () => {
    if (!headingScrollActive(scroller.store.snapshot()) && addressShowsPage())
      rememberScroll(pageScrollTop());
  };

  // Pending: look again whenever the Page draws or grows, until the target
  // is there. The wait starts once this Page is open.
  useEffect(() => {
    const element = article.current;
    if (scroll.name !== "pending" || !element) return;
    const look = () => {
      if (targetReady(scroll.target)) located();
    };
    look();
    const subscription = merge(mutations(element), resizes(element))
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(look);
    subscription.add(timer(SEEK_MS).subscribe(() => dispatch({ type: "expired" })));
    return () => subscription.unsubscribe();
  }, [scroll, pageId, projectId]);

  // Settling: layout drawn late above the target scrolls to it again.
  useEffect(() => {
    const element = article.current;
    if (scroll.name !== "settling" || !element) return;
    const subscription = resizes(element)
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(() => dispatch({ type: "resized" }));
    subscription.add(timer(SETTLE_MS).subscribe(() => dispatch({ type: "settled" })));
    return () => subscription.unsubscribe();
  }, [scroll]);

  // The history entry showing this Page keeps its scroll position for Back
  // and Forward. Not while a scroll is pending or moving: during a Page swap
  // the document is short and the position clamps.
  useEffect(() => {
    if (scroll.name === "done") remember();
  }, [scroll]);
  useEffect(() => {
    // Capturing, so the phone's own scroll box (page-scroller.ts) is heard too.
    const subscription = fromEvent(window, "scroll", { passive: true, capture: true })
      .pipe(auditTime(SCROLL_RECORD_MS))
      .subscribe(remember);
    return () => subscription.unsubscribe();
  }, []);

  /**
   * Show heading `anchor` of the open Page and put it in the address.
   */
  function showHere(anchor: string) {
    const routeId = shownRouteId() ?? latest.current.session?.pageId ?? null;
    const state = history.state as Record<string, unknown> | null;
    writeRoute(`${location.pathname}${location.search}${anchorFragment(anchor)}`, {
      state,
    });
    scroller.request(routeId, anchor);
  }

  // Links in Page content to this app's Pages open here. The editor handles
  // a click on a link it edits (its link menu); a read-only Page's links and
  // the menu's Open link come here.
  useEffect(() => {
    const click = (event: MouseEvent) => {
      if (!isPlainNavigation(event)) return;
      const targetEl = event.target as Element | null;
      const link = targetEl?.closest?.("a[href]");
      if (!link || link.hasAttribute("download") || link.closest(".wordgard-widget")) return;
      if (!link.closest("[data-block-id], .link-popover, .page-outline, .go-to-page")) return;
      const target = inAppLink(link.getAttribute("href"), location.href);
      if (!target) return;
      event.preventDefault();
      const here =
        target.samePage ||
        (target.route.kind === "page" && target.route.pageId === latest.current.session?.pageId);
      if (here) {
        if (target.anchor) showHere(target.anchor);
      } else latest.current.onOpenRoute(target.route, target.anchor);
    };
    document.addEventListener("click", click);
    return () => document.removeEventListener("click", click);
  }, []);

  // The "#" beside the heading under the pointer. A heading's row reaches
  // left across the gutter and any indent the "#" sits in, so the pointer can
  // approach the "#" from either side. The pointer's position is checked
  // again on scroll, which moves headings under a still pointer. Leaving a
  // row hides the "#" 150ms later, so a path from the text to it may cut a
  // corner. Typing hides it until the pointer moves.
  useEffect(() => {
    const element = article.current;
    if (!element) return;
    /**
     * Where the pointer is, in the viewport, while it is over the article.
     */
    let pointer: { x: number; y: number } | null = null;
    /** Whether a key was pressed since the pointer last moved. */
    let typing = false;
    /**
     * The heading whose row holds (x, y) left of its text. The probe looks
     * at the article's middle, which a heading spanning the content column
     * covers, including one indented in a list item or quote.
     */
    const probeRow = (x: number, y: number) => {
      if (typeof document.elementFromPoint !== "function") return null;
      const box = element.getBoundingClientRect();
      const middle = box.left + box.width / 2;
      if (x < box.left || x >= middle) return null;
      const position = headingPosition(document.elementFromPoint(middle, y));
      // A heading in a table cell has no row beyond its cell.
      if (!position || position.heading.closest("td, th")) return null;
      return x < position.heading.getBoundingClientRect().left ? position : null;
    };

    let anchorsFor: import("../types/pages.d.ts").PageDoc | null = null;

    let anchors: ReturnType<typeof pageHeadingAnchors> = [];
    /** The open Page's anchors, computed again only when its doc changes. */
    const currentAnchors = () => {
      const doc = latest.current.session?.doc ?? null;
      if (doc !== anchorsFor) {
        anchorsFor = doc;
        anchors = doc ? pageHeadingAnchors(doc) : [];
      }
      return anchors;
    };
    /**
     * "keep" over the "#", the hovered heading's state, or null.
     */
    const resolve = ({
      target,
      x,
      y,
    }: {
      target: Element | null;
      x: number;
      y: number;
    }): HoveredHeading | "keep" | null => {
      const hit =
        target ??
        (typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null);
      if (hit?.closest?.(".heading-anchor")) return "keep";
      if (hit && !element.contains(hit)) return null;
      // A table cell is its own column: its row doesn't reach other cells.
      const position =
        headingPosition(hit) ??
        (Number.isFinite(x) && !hit?.closest?.("td, th") ? probeRow(x, y) : null);
      if (!position) return null;
      const entry = currentAnchors().find(
        (anchor) => anchor.blockId === position.blockId && anchor.index === position.index,
      );
      if (!entry) return null;
      const box = element.getBoundingClientRect();
      const heading = position.heading.getBoundingClientRect();
      const line = parseFloat(getComputedStyle(position.heading).lineHeight);
      const lineHeight = Number.isFinite(line) ? Math.min(line, heading.height) : heading.height;
      const gutter = heading.left - box.left;
      return {
        anchor: entry.anchor,
        text: entry.text,
        top: heading.top - box.top + Math.max(0, (lineHeight - BUTTON_SIZE) / 2),
        // Left of the heading, in the article's padding and the margin
        // beyond it, or at its right end where the screen has no room left
        // of the text (phones).
        left:
          heading.left >= BUTTON_SIZE + 4
            ? gutter - BUTTON_SIZE
            : heading.right - box.left - BUTTON_SIZE,
      };
    };

    const sameSpot = (a: HoveredHeading | null, b: HoveredHeading | null): boolean =>
      a === b || (!!a && !!b && a.anchor === b.anchor && a.top === b.top && a.left === b.left);

    const show = (next: HoveredHeading | "keep" | null) => {
      // Nothing shows once the pointer has left the article, even from a
      // sample taken before, or after a key until the pointer moves.
      if (next === "keep" || (next !== null && (pointer === null || typing))) return;
      setHovered((current) => (sameSpot(current, next) ? current : next));
    };

    const fromPointer = (event: Event) => {
      const pointerEvent = event as PointerEvent;
      const { clientX: x, clientY: y } = pointerEvent;
      // Browsers send pointerover when a scroll moves content under a still
      // pointer; only a pointer that moves ends typing.
      if (!pointer || pointer.x !== x || pointer.y !== y) typing = false;
      pointer = { x, y };
      return { target: pointerEvent.target as Element | null, x, y };
    };
    const subscription = merge(
      merge(fromEvent(element, "pointerover"), fromEvent(element, "pointermove")).pipe(
        map(fromPointer),
      ),
      fromEvent(window, "scroll", { passive: true, capture: true }).pipe(
        filter(() => pointer !== null),
        map(() => {
          const current = pointer as { x: number; y: number };
          return { target: null as Element | null, x: current.x, y: current.y };
        }),
      ),
    )
      .pipe(
        auditTime(0, animationFrameScheduler),
        map(resolve),
        // Each frame off a row is another null; only the first starts the
        // grace, so moving on through the Page doesn't keep the "#".
        distinctUntilChanged((a, b) => a === null && b === null),
        switchMap((next) =>
          next === null ? timer(HIDE_GRACE_MS).pipe(map(() => null)) : of(next),
        ),
      )
      .subscribe(show);
    const leave = () => {
      pointer = null;
      setHovered(null);
    };
    subscription.add(fromEvent(element, "pointerleave").subscribe(leave));
    subscription.add(
      fromEvent(element, "keydown").subscribe(() => {
        typing = true;
        setHovered(null);
      }),
    );
    return () => {
      subscription.unsubscribe();
      setHovered(null);
    };
  }, [pageId]);

  // A copy that works says nothing: the address bar already shows the
  // section's link. Only a failed copy reports.

  async function copy(anchor: string) {
    showHere(anchor);
    try {
      await navigator.clipboard.writeText(location.href);
    } catch {
      latest.current.onError?.("Couldn't copy the link. You can copy it from the address bar.");
    }
  }

  if (!hovered) return null;
  return (
    <button
      type="button"
      className="heading-anchor"
      style={{ top: hovered.top, left: hovered.left }}
      aria-label={`Copy link to section ${hovered.text.trim() || "Untitled"}`}
      title="Copy link to section"
      onClick={() => void copy(hovered.anchor)}
    >
      <Hash size={15} aria-hidden="true" />
    </button>
  );
}
