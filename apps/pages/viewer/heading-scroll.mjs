// @ts-check
// Runs heading-links.mjs's scroll machine for the shell. It exists from page
// load, before the editor or a Page session: the address's heading is asked
// for at boot, and the reader scrolling the loading preview calls it off.
// HeadingAnchors (with the open Page) reports the target drawn and runs the
// scroll; this side owns the requests and the reader's intent.
//
// Back and Forward ask for the position the history entry recorded
// (routes.mjs rememberScroll), or its heading when it has none. A load or
// reload asks only for the address's heading, and the browser's own scroll
// restoration (left on "auto") still covers every other screen.
import { EMPTY, filter, fromEvent, merge, switchMap } from "rxjs";
import { readPageRoute, savedScroll } from "../shared/routes.mjs";
import {
  anchorFromHash,
  headingScrollActive,
  headingScrollTransition,
  initialHeadingScroll,
} from "./heading-links.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {{ kind: "anchor"; anchor: string } | { kind: "position"; y: number }} HeadingScrollTarget
 * @typedef {
 *   | { name: "idle" }
 *   | { name: "pending"; routeId: string; target: HeadingScrollTarget }
 *   | { name: "settling"; routeId: string; target: HeadingScrollTarget }
 *   | { name: "done" }
 *   | { name: "cancelled" }
 * } HeadingScrollState
 * @typedef {
 *   | { type: "requested"; routeId: string | null; target: HeadingScrollTarget | null }
 *   | { type: "navigated"; routeId: string | null }
 *   | { type: "located"; pageId?: string | null; projectId?: string | null }
 *   | { type: "resized" }
 *   | { type: "expired" }
 *   | { type: "settled" }
 *   | { type: "userIntent" }
 * } HeadingScrollEvent
 * @typedef {{
 *   readonly href: string;
 *   readonly hash: string;
 *   readonly pathname: string;
 *   readonly search: string;
 * }} HeadingScrollLocationLike
 */

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/** The reader taking over: scrolling with a wheel, touch or keys, typing,
 * or pressing a pointer (a click, or a drag on the scrollbar).
 * @param {EventTarget} target
 * @returns {import("rxjs").Observable<Event>} */
export function readerIntent(target) {
  const options = { capture: true, passive: true };
  return merge(
    fromEvent(target, "wheel", options),
    fromEvent(target, "touchmove", options),
    fromEvent(target, "pointerdown", options),
    fromEvent(target, "keydown", options).pipe(
      filter((event) => {
        const keyEvent = /** @type {KeyboardEvent} */ (event);
        return !MODIFIERS.has(keyEvent.key);
      }),
    ),
  );
}

/** The Page or Project id an address names, or null.
 * @param {string | URL} href
 * @returns {string | null} */
export function routeIdOf(href) {
  const route = readPageRoute(href);
  if (route.kind === "page") return route.pageId;
  if (route.kind === "project") return route.projectId;
  return null;
}

export class HeadingScroll {
  /** @type {Store<HeadingScrollState>} */
  store = new Store(/** @type {HeadingScrollState} */ (initialHeadingScroll));
  /** @type {EventTarget} */
  #window;
  /** @type {import("../shared/routes.mjs").HistoryLike} */
  #history;
  /** @type {HeadingScrollLocationLike} */
  #location;
  /** @type {import("rxjs").Subscription | null} */
  #subscription = null;

  /**
   * @param {{
   *   window?: EventTarget;
   *   history?: import("../shared/routes.mjs").HistoryLike;
   *   location?: HeadingScrollLocationLike;
   * }} [options]
   */
  constructor({
    window = globalThis.window,
    history = globalThis.history,
    location = globalThis.location,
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

  /** Run one event; returns its effects for the caller to run.
   * @param {HeadingScrollEvent} event
   * @returns {string[]} */
  dispatch(event) {
    const { state, effects } = headingScrollTransition(this.store.snapshot(), event);
    this.store.update(() => /** @type {HeadingScrollState} */ (state));
    return effects;
  }

  /** Show heading `anchor` of route `routeId` (a Page or Project id).
   * @param {string | null} routeId
   * @param {string | null | undefined} anchor */
  request(routeId, anchor) {
    this.dispatch({
      type: "requested",
      routeId,
      target: anchor ? { kind: "anchor", anchor } : null,
    });
  }

  /** Page load: the address's heading. */
  requestFromAddress() {
    this.request(routeIdOf(this.#location.href), anchorFromHash(this.#location.hash));
  }

  /** Back, Forward or a typed fragment: the entry's recorded position, or
   * else its heading. */
  requestFromHistory() {
    const y = savedScroll({ history: this.#history, location: this.#location });
    const anchor = anchorFromHash(this.#location.hash);
    this.dispatch({
      type: "requested",
      routeId: routeIdOf(this.#location.href),
      target: y !== null ? { kind: "position", y } : anchor ? { kind: "anchor", anchor } : null,
    });
  }

  /** The app opened `routeId` (null: a screen with no Page).
   * @param {string | null | undefined} routeId */
  navigated(routeId) {
    this.dispatch({ type: "navigated", routeId: routeId ?? null });
  }
}
