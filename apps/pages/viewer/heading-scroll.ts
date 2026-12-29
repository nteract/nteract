// Runs heading-links.ts's scroll machine for the shell. It exists from page
// load, before the editor or a Page session: the address's heading is asked
// for at boot, and the reader scrolling the loading preview calls it off.
// HeadingAnchors (with the open Page) reports the target drawn and runs the
// scroll; this side owns the requests and the reader's intent.
//
// Back and Forward ask for the position the history entry recorded
// (shared/routes.ts rememberScroll), or its heading when it has none. A load or
// reload asks only for the address's heading, and the browser's own scroll
// restoration (left on "auto") still covers every other screen.
import { EMPTY, filter, fromEvent, merge, switchMap } from "rxjs";
import {
  EXPANDED_STATE_KEY,
  anchorFragment,
  isProjectDocumentRoute,
  readPageRoute,
  savedScroll,
  writeRoute,
} from "../shared/routes.ts";
import {
  anchorFromHash,
  headingScrollActive,
  headingScrollTransition,
  initialHeadingScroll,
} from "./heading-links.ts";
import { Store } from "./store.ts";

export type HeadingScrollTarget =
  | { kind: "anchor"; anchor: string }
  | { kind: "position"; y: number };
export type HeadingScrollState =
  | { name: "idle" }
  | { name: "pending"; routeId: string; target: HeadingScrollTarget }
  | { name: "settling"; routeId: string; target: HeadingScrollTarget }
  | { name: "done" }
  | { name: "cancelled" };
export type HeadingScrollEvent =
  | { type: "requested"; routeId: string | null; target: HeadingScrollTarget | null }
  | { type: "navigated"; routeId: string | null }
  | { type: "located"; pageId?: string | null; projectId?: string | null }
  | { type: "resized" }
  | { type: "expired" }
  | { type: "settled" }
  | { type: "userIntent" };
export type HeadingScrollLocationLike = {
  readonly href: string;
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
};

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/**
 * The reader taking over: scrolling with a wheel, touch or keys, typing,
 * or pressing a pointer (a click, or a drag on the scrollbar).
 */
export function readerIntent(target: EventTarget): import("rxjs").Observable<Event> {
  const options = { capture: true, passive: true };
  return merge(
    fromEvent(target, "wheel", options),
    fromEvent(target, "touchmove", options),
    fromEvent(target, "pointerdown", options),
    fromEvent(target, "keydown", options).pipe(
      filter((event) => {
        const keyEvent = event as KeyboardEvent;
        return !MODIFIERS.has(keyEvent.key);
      }),
    ),
  );
}

/**
 * The Page or Project whose document an address opens, or null.
 */
export function routeIdOf(href: string | URL): string | null {
  const route = readPageRoute(href);
  if (route.kind === "page") return route.pageId;
  if (isProjectDocumentRoute(route)) return route.projectId;
  return null;
}

export class HeadingScroll {
  store: Store<HeadingScrollState> = new Store(initialHeadingScroll as HeadingScrollState);

  #window: EventTarget;

  #history: import("../shared/routes.ts").HistoryLike;

  #location: HeadingScrollLocationLike;

  #subscription: import("rxjs").Subscription | null = null;

  constructor({
    window = globalThis.window,
    history = globalThis.history,
    location = globalThis.location,
  }: {
    window?: EventTarget;
    history?: import("../shared/routes.ts").HistoryLike;
    location?: HeadingScrollLocationLike;
  } = {}) {
    this.#window = window;
    this.#history = history;
    this.#location = location;
  }

  /** Listen for the reader's intent while a scroll is active, and for
   * Back, Forward and a fragment typed into the address. */
  start() {
    if (this.#subscription) return;
    this.#subscription = this.store
      .select(headingScrollActive)
      .pipe(switchMap((active) => (active ? readerIntent(this.#window) : EMPTY)))
      .subscribe(() => this.dispatch({ type: "userIntent" }));
    this.#subscription.add(
      merge(fromEvent(this.#window, "popstate"), fromEvent(this.#window, "hashchange")).subscribe(
        () => this.requestFromHistory(),
      ),
    );
  }

  stop() {
    this.#subscription?.unsubscribe();
    this.#subscription = null;
  }

  /**
   * Run one event; returns its effects for the caller to run.
   */
  dispatch(event: HeadingScrollEvent): string[] {
    const { state, effects } = headingScrollTransition(this.store.snapshot(), event);
    this.store.update(() => state as HeadingScrollState);
    return effects;
  }

  /**
   * Show heading `anchor` of route `routeId` (a Page or Project id).
   */
  request(routeId: string | null, anchor: string | null | undefined) {
    this.dispatch({
      type: "requested",
      routeId,
      target: anchor ? { kind: "anchor", anchor } : null,
    });
  }

  /**
   * Show heading `anchor` of the open document and put it in the address.
   * `routeId` names the document for an address that shows something else.
   * The new entry is the reader's, never a maximized overlay's own.
   */
  showSection(anchor: string, routeId: string | null) {
    const { href, pathname, search } = this.#location;
    const { [EXPANDED_STATE_KEY]: _overlay, ...state } = (this.#history.state ?? {}) as Record<
      string,
      unknown
    >;
    writeRoute(`${pathname}${search}${anchorFragment(anchor)}`, {
      state,
      history: this.#history,
      location: this.#location,
    });
    this.request(routeId ?? routeIdOf(href), anchor);
  }

  /** Page load: the address's heading. */
  requestFromAddress() {
    this.request(routeIdOf(this.#location.href), anchorFromHash(this.#location.hash));
  }

  /** Back, Forward or a typed fragment: the entry's recorded position, or
   * else its heading. */
  requestFromHistory() {
    // An editor returning from a maximized table restores its active cell.
    // Its previous Page offset would override that newer position.
    if ("scrollRestoration" in this.#history && this.#history.scrollRestoration === "manual")
      return;
    const y = savedScroll({ history: this.#history, location: this.#location });
    const anchor = anchorFromHash(this.#location.hash);
    this.dispatch({
      type: "requested",
      routeId: routeIdOf(this.#location.href),
      target: y !== null ? { kind: "position", y } : anchor ? { kind: "anchor", anchor } : null,
    });
  }

  /**
   * The app opened `routeId` (null: a screen with no Page).
   */
  navigated(routeId: string | null | undefined) {
    this.dispatch({ type: "navigated", routeId: routeId ?? null });
  }
}
