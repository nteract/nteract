// The "Get started" screen an empty account sees (GetStarted.tsx): which
// starters the deployment offers, which one's tab is selected, whether its
// preview has drawn, and a copy in progress.
//
//   offers    loading ──offersLoaded (some)──▶ ready
//                │  └────offersLoaded (none)──▶ none
//                └──offersFailed──▶ failed ──retryOffers──▶ retrying
//             (`retrying` answers as `loading` does)
//   preview   loading ──previewDrawn──▶ drawn
//                └──────previewFailed─▶ failed ──retryPreview──▶ loading
//             (`select` returns it to loading for the new tab)
//   copy      idle ──copy──▶ copying ──copied──▶ idle
//                               └────copyFailed──▶ failed ──copy──▶ copying
//
// One state object holds the three, because a tab change resets the preview
// and clears a copy failure. `none` ends the screen: the library shows its
// ordinary empty state instead. `failed` keeps the screen, with a way to ask
// again where the examples go; `retrying` is a state of its own so the screen
// stays while it asks, where `loading` shows nothing yet.
//
// A copy is one request at a time. `copy` while `copying` changes nothing, so
// a double click makes one Page. Tabs stay usable during a copy; the copy
// in flight is the one for the tab selected when it started.
//
// Preview answers name the starter they drew. An answer for a tab that is no
// longer selected changes nothing.
//
// Effects, run by the screen after the transition:
//   { type: "loadOffers" }             GET /api/starters
//   { type: "createCopy", id }         create the Page and open it
import type { StarterId, StarterOffer } from "../shared/starter-pages.ts";

export type GetStartedState = {
  offers: "loading" | "ready" | "none" | "failed" | "retrying";
  starters: readonly StarterOffer[];
  selected: StarterId | null;
  preview: "loading" | "drawn" | "failed";
  copy: "idle" | "copying" | "failed";
  /** The starter a copy in flight, or the last failed one, was for. */
  copyOf: StarterId | null;
};
export type GetStartedEvent =
  | { type: "offersLoaded"; starters: readonly StarterOffer[] }
  | { type: "offersFailed" }
  | { type: "retryOffers" }
  | { type: "select"; id: StarterId }
  | { type: "previewDrawn"; id: StarterId }
  | { type: "previewFailed"; id: StarterId }
  | { type: "retryPreview" }
  | { type: "copy" }
  | { type: "copied" }
  | { type: "copyFailed" };
export type GetStartedEffect = { type: "loadOffers" } | { type: "createCopy"; id: StarterId };
type Result = { state: GetStartedState; effects: GetStartedEffect[] };

export const EVENTS = Object.freeze([
  "offersLoaded",
  "offersFailed",
  "retryOffers",
  "select",
  "previewDrawn",
  "previewFailed",
  "retryPreview",
  "copy",
  "copied",
  "copyFailed",
] as const);

/** The screen's first state and effect. */
export function start(): Result {
  return {
    state: {
      offers: "loading",
      starters: [],
      selected: null,
      preview: "loading",
      copy: "idle",
      copyOf: null,
    },
    effects: [{ type: "loadOffers" }],
  };
}

/** The offers are being asked for. */
const asking = (state: GetStartedState) =>
  state.offers === "loading" || state.offers === "retrying";

const stay = (state: GetStartedState): Result => ({ state, effects: [] });

/**
 * The next state and its effects. Pure: an event that changes nothing
 * returns the same state object and no effects.
 */
export function transition(state: GetStartedState, event: GetStartedEvent): Result {
  switch (event.type) {
    case "offersLoaded": {
      if (!asking(state)) return stay(state);
      const [first] = event.starters;
      if (!first) return { state: { ...state, offers: "none" }, effects: [] };
      return {
        state: { ...state, offers: "ready", starters: event.starters, selected: first.id },
        effects: [],
      };
    }
    case "offersFailed":
      if (!asking(state)) return stay(state);
      return { state: { ...state, offers: "failed" }, effects: [] };
    case "retryOffers":
      if (state.offers !== "failed") return stay(state);
      return { state: { ...state, offers: "retrying" }, effects: [{ type: "loadOffers" }] };
    case "select":
      if (
        state.offers !== "ready" ||
        state.selected === event.id ||
        !state.starters.some((starter) => starter.id === event.id)
      )
        return stay(state);
      return {
        state: {
          ...state,
          selected: event.id,
          preview: "loading",
          // A failure belongs to the tab it happened on.
          ...(state.copy === "failed" && { copy: "idle" as const, copyOf: null }),
        },
        effects: [],
      };
    case "previewDrawn":
    case "previewFailed":
      if (state.selected !== event.id || state.preview !== "loading") return stay(state);
      return {
        state: { ...state, preview: event.type === "previewDrawn" ? "drawn" : "failed" },
        effects: [],
      };
    case "retryPreview":
      if (state.preview !== "failed" || !state.selected) return stay(state);
      return {
        state: { ...state, preview: "loading" },
        effects: [],
      };
    case "copy":
      if (state.offers !== "ready" || state.copy === "copying" || !state.selected)
        return stay(state);
      return {
        state: { ...state, copy: "copying", copyOf: state.selected },
        effects: [{ type: "createCopy", id: state.selected }],
      };
    case "copied":
      if (state.copy !== "copying") return stay(state);
      return { state: { ...state, copy: "idle", copyOf: null }, effects: [] };
    case "copyFailed":
      if (state.copy !== "copying") return stay(state);
      // The failure shows only on the tab the copy was for.
      return {
        state:
          state.selected === state.copyOf
            ? { ...state, copy: "failed" }
            : { ...state, copy: "idle", copyOf: null },
        effects: [],
      };
  }
}

/**
 * The tab an arrow, Home or End key moves to from `selected`, or null when
 * the key isn't one of them. The tabs are one row, so only the horizontal
 * arrows move; they wrap.
 */
export function tabForKey(
  ids: readonly StarterId[],
  selected: StarterId | null,
  key: string,
): StarterId | null {
  if (!ids.length) return null;
  const at = Math.max(0, selected ? ids.indexOf(selected) : 0);
  const next =
    key === "ArrowRight"
      ? (at + 1) % ids.length
      : key === "ArrowLeft"
        ? (at - 1 + ids.length) % ids.length
        : key === "Home"
          ? 0
          : key === "End"
            ? ids.length - 1
            : -1;
  return next < 0 ? null : ids[next];
}

/**
 * The flag on the preview's agent caret: "{first name}’s agent", or "Your
 * agent" when the account shows no name of its own (none, its principal, or
 * an email address). A long first name is cut to `max` characters.
 */
export function agentFlag(
  displayName: string | null | undefined,
  principal?: string | null,
  max = 14,
): string {
  const shown = displayName?.trim() ?? "";
  const first = shown === principal || /@|%40/i.test(shown) ? "" : shown.split(/\s+/)[0];
  if (!first) return "Your agent";
  const letters = [...first];
  const name = letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : first;
  return `${name}’s agent`;
}
