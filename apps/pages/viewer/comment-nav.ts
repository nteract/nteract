/**
 * Navigation for the comments panel. One pure transition function owns which
 * view shows: the thread list, or one thread drilled into from it. Effects
 * (scroll restoration, focus) run in the panel after the transition.
 *
 * States:
 *   { name: "list", scroll }               the grouped thread list
 *   { name: "thread", id, listScroll }     one thread; Back returns to the list
 *   { name: "review", id, queue, listScroll }     full-width review of one thread at a time
 *
 * Events:
 *   { type: "open", id, scroll }           drill into a thread from the list
 *   { type: "show", id, queue }                   reveal a thread from outside (a passage click)
 *   { type: "back" }                       return to the list at its saved scroll
 *   { type: "step", by, ids }              move to the previous/next thread in `ids`
 *   { type: "sync", ids }                  the visible thread ids changed
 *   { type: "review", id }                 enter review at a thread
 *   { type: "go", id, queue? }                     move to a thread, keeping the current mode
 *   { type: "exit" }                       leave review for that thread's drill-in view
 */

export type CommentReviewQueue = "open" | "resolved";
export type CommentNavState =
  | { name: "list"; scroll: number }
  | { name: "thread"; id: string; listScroll: number }
  | { name: "review"; id: string; queue: CommentReviewQueue; listScroll: number };
export type CommentNavEvent =
  | { type: "open"; id: string | null | undefined; scroll?: number }
  | { type: "show"; id: string | null | undefined; queue?: CommentReviewQueue }
  | { type: "back" }
  | { type: "step"; by: number; ids?: readonly string[] }
  | { type: "sync"; ids?: readonly string[] }
  | { type: "review"; id: string | null | undefined; scroll?: number }
  | { type: "go"; id: string | null | undefined; queue?: CommentReviewQueue }
  | { type: "exit" };
export type ThreadLocationInfo = {
  order: readonly [number, number];
  headings?: readonly string[];
  blockSurvives?: boolean;
};
export type ReviewKeyEvent = {
  defaultPrevented?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  key: string;
  target?: { closest?: (selector: string) => unknown } | EventTarget | null;
};

const saved = (state: CommentNavState, scroll: number | undefined): number =>
  state.name === "list" ? (scroll ?? state.scroll) : state.listScroll;

export const LIST: Readonly<Extract<CommentNavState, { name: "list" }>> = Object.freeze({
  name: "list",
  scroll: 0,
});

// Only an explicit choice changes the review queue. Peer edits may change
// the selected thread's state while the reader is still in its conversation.

function selectReviewThread(
  state: Extract<CommentNavState, { name: "review" }>,
  id: string,
  queue: CommentReviewQueue = state.queue,
): Extract<CommentNavState, { name: "review" }> {
  return state.id === id && state.queue === queue ? state : { ...state, id, queue };
}

export function navigate(state: CommentNavState, event: CommentNavEvent): CommentNavState {
  switch (event.type) {
    case "open":
      if (!event.id) return state;
      return {
        name: "thread",
        id: event.id,
        listScroll: state.name === "list" ? (event.scroll ?? 0) : state.listScroll,
      };
    case "show":
      if (!event.id) return state;
      if (state.name === "review") return selectReviewThread(state, event.id, event.queue);
      if (state.name === "thread" && state.id === event.id) return state;
      return {
        name: "thread",
        id: event.id,
        listScroll: state.name === "list" ? state.scroll : state.listScroll,
      };
    case "back":
      return state.name === "list" ? state : { name: "list", scroll: state.listScroll };
    case "review":
      if (!event.id) return state;
      return {
        name: "review",
        id: event.id,
        queue: "open",
        listScroll: saved(state, event.scroll),
      };
    case "go":
      if (!event.id || state.name === "list") return state;
      if (state.name === "review") return selectReviewThread(state, event.id, event.queue);
      return state.id === event.id ? state : { ...state, id: event.id };
    case "exit":
      return state.name === "review"
        ? { name: "thread", id: state.id, listScroll: state.listScroll }
        : state;
    case "step": {
      if (state.name === "list") return state;
      const ids = event.ids ?? [];
      const index = ids.indexOf(state.id);
      const next = index < 0 ? undefined : ids[index + event.by];
      return next ? { ...state, id: next } : state;
    }
    case "sync":
      // A thread deleted elsewhere can't stay on screen; fall back to the list.
      if (state.name !== "list" && !(event.ids ?? []).includes(state.id))
        return { name: "list", scroll: state.listScroll };
      return state;
    default:
      return state;
  }
}

/**
 * Position of the current thread among `ids`, for an "n of m" label.
 */
export function position(
  state: CommentNavState,
  ids: readonly string[],
): { index: number; total: number } | null {
  if (state.name === "list") return null;
  const index = ids.indexOf(state.id);
  return index < 0 ? null : { index: index + 1, total: ids.length };
}

/**
 * Group threads under the nearest heading above their anchor, in document
 * order. `locate(thread)` returns `{ order, headings }` (see threadLocation).
 * Detached threads (no surviving block) collect in a final group.
 */
export function groupByHeading<T>(
  threads: readonly T[],
  locate: (thread: T) => ThreadLocationInfo,
): { key: string; heading: string | null; threads: T[] }[] {
  const located = threads.map((thread) => ({ thread, location: locate(thread) }));
  located.sort(
    (a, b) =>
      a.location.order[0] - b.location.order[0] || a.location.order[1] - b.location.order[1],
  );

  const groups: { key: string; heading: string | null; threads: T[] }[] = [];
  for (const { thread, location } of located) {
    const heading = location.blockSurvives === false ? null : (location.headings?.at(-1) ?? "");
    const key = heading === null ? "\u0000detached" : heading;
    const last = groups.at(-1);
    if (last && last.key === key) last.threads.push(thread);
    else groups.push({ key, heading, threads: [thread] });
  }
  return groups;
}

/**
 * The thread to show after resolving `id` in review: the next open thread
 * after it, else the previous one, else none (all caught up).
 */
export function afterResolve(id: string, openIds: readonly string[]): string | null {
  const index = openIds.indexOf(id);
  if (index < 0) return openIds[0] ?? null;
  return openIds[index + 1] ?? openIds[index - 1] ?? null;
}

const EDITABLE =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]';

/**
 * Review-mode keyboard command for a keydown, or null when the key isn't one.
 */
export function reviewKey(
  event: ReviewKeyEvent,
): "exit" | "next" | "previous" | "reply" | "resolve" | null {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return null;
  const target =
    event.target && typeof event.target === "object" && "closest" in event.target
      ? (event.target as { closest?: (selector: string) => unknown })
      : null;
  if (target?.closest?.(EDITABLE) || event.isComposing) return null;
  if (event.key === "Escape") return "exit";
  switch (event.key.toLowerCase()) {
    case "j":
      return "next";
    case "k":
      return "previous";
    case "r":
      return "reply";
    case "e":
      return "resolve";
    default:
      return null;
  }
}
