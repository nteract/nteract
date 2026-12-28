// A Project's intro in its listing head (LibraryList.tsx ProjectBanner): the
// Project's own content, read-only, folded open under the description.
//
//   folded ──open──▶ loading ──loaded──▶ open ──fold──▶ folded (keeps the intro)
//      ▲                │ └────refused──▶ failed ──retry──▶ loading
//      └──────fold──────┴──────────────────┘
//   folded (keeping an intro) ──open, same Project──▶ open, with no read
//   any state ──leave──▶ folded, keeping nothing
//
// A fold from `open` keeps the intro it read, so opening the same Project
// again shows it at once. `leave` is the banner showing another Project: it
// keeps nothing. `open` for another Project while one is loading, open or
// failed starts over for that Project.
//
// A refusal says whether asking again can help (`retry`). `retry` moves on
// only from a failure that said it can.
//
// Each load has a number, counted up through every state, and its answer
// names it. An answer whose number is not the one the state waits for
// changes nothing, so a read that outlives a fold, a retry or a change of
// Project never shows.
//
// Effects, run by the banner after the transition:
//   { type: "load", projectId, request }   read the Project's preview
//   { type: "cancel" }                     drop the read in flight
export type ProjectIntroState<T> =
  | { name: "folded"; request: number; kept: { projectId: string; intro: T } | null }
  | { name: "loading"; request: number; projectId: string }
  | { name: "open"; request: number; projectId: string; intro: T }
  | { name: "failed"; request: number; projectId: string; retry: boolean };
export type ProjectIntroEvent<T> =
  | { type: "open"; projectId: string }
  | { type: "fold" }
  | { type: "leave" }
  | { type: "loaded"; request: number; intro: T }
  | { type: "refused"; request: number; retry: boolean }
  | { type: "retry" };
export type ProjectIntroEffect =
  | { type: "load"; projectId: string; request: number }
  | { type: "cancel" };
export type ProjectIntroStep<T> = { state: ProjectIntroState<T>; effects: ProjectIntroEffect[] };

export const EVENTS = Object.freeze([
  "open",
  "fold",
  "leave",
  "loaded",
  "refused",
  "retry",
] as const);

/** The banner's first state: folded, with nothing read. */
export function start<T>(): ProjectIntroStep<T> {
  return { state: { name: "folded", request: 0, kept: null }, effects: [] };
}

const stay = <T>(state: ProjectIntroState<T>): ProjectIntroStep<T> => ({ state, effects: [] });

function load<T>(
  state: ProjectIntroState<T>,
  projectId: string,
  before: ProjectIntroEffect[] = [],
): ProjectIntroStep<T> {
  const request = state.request + 1;
  return {
    state: { name: "loading", request, projectId },
    effects: [...before, { type: "load", projectId, request }],
  };
}

/**
 * The next state and its effects. Pure: an event that changes nothing
 * returns the same state object and no effects.
 */
export function transition<T>(
  state: ProjectIntroState<T>,
  event: ProjectIntroEvent<T>,
): ProjectIntroStep<T> {
  const cancel: ProjectIntroEffect[] = state.name === "loading" ? [{ type: "cancel" }] : [];
  switch (event.type) {
    case "open":
      if (state.name === "folded") {
        if (state.kept?.projectId !== event.projectId) return load(state, event.projectId);
        return {
          state: { name: "open", request: state.request, ...state.kept },
          effects: [],
        };
      }
      if (state.projectId === event.projectId) return stay(state);
      return load(state, event.projectId, cancel);
    case "fold":
      if (state.name === "folded") return stay(state);
      return {
        state: {
          name: "folded",
          request: state.request,
          kept: state.name === "open" ? { projectId: state.projectId, intro: state.intro } : null,
        },
        effects: cancel,
      };
    case "leave":
      if (state.name === "folded" && !state.kept) return stay(state);
      return { state: { name: "folded", request: state.request, kept: null }, effects: cancel };
    case "loaded":
      if (state.name !== "loading" || state.request !== event.request) return stay(state);
      return {
        state: {
          name: "open",
          request: state.request,
          projectId: state.projectId,
          intro: event.intro,
        },
        effects: [],
      };
    case "refused":
      if (state.name !== "loading" || state.request !== event.request) return stay(state);
      return {
        state: {
          name: "failed",
          request: state.request,
          projectId: state.projectId,
          retry: event.retry,
        },
        effects: [],
      };
    case "retry":
      if (state.name !== "failed" || !state.retry) return stay(state);
      return load(state, state.projectId);
  }
}

/**
 * Whether preview content (model/page-preview.ts) shows a reader nothing:
 * no text but white space, and no picture, view, table, rule or checkbox.
 */
export function emptyIntro(blocks: readonly { content: unknown }[]): boolean {
  const shows = (node: unknown): boolean => {
    if (typeof node === "string") return node.trim() !== "";
    if (!Array.isArray(node)) return false;
    const [tag, , ...children] = node;
    if (typeof tag !== "string") return node.some(shows);
    return SOLID.has(tag) || children.some(shows);
  };
  return !blocks.some((block) => shows(block.content));
}

const SOLID = new Set(["img", "figure", "table", "hr", "input"]);

const plain = (node: unknown): string =>
  typeof node === "string"
    ? node
    : Array.isArray(node)
      ? (typeof node[0] === "string" ? node.slice(2) : node).map(plain).join("")
      : "";
const words = (text: string) => text.trim().replace(/\s+/g, " ");
/** Elements a paragraph can hold that its text alone doesn't stand for. */
const MORE_THAN_TEXT = new Set(["a", "img", "input", "figure"]);
const holdsMore = (node: unknown): boolean =>
  Array.isArray(node) &&
  ((typeof node[0] === "string" && MORE_THAN_TEXT.has(node[0])) || node.some(holdsMore));

/**
 * `blocks` as the banner draws them under `description`: without their
 * opening node when it is a paragraph whose text is the description and
 * which holds no link, picture, checkbox or figure, so an intro that starts
 * with the description doesn't say it twice. An intro that says nothing else
 * keeps the paragraph.
 */
export function introBlocks<B extends { content: unknown[] }>(
  blocks: readonly B[],
  description: string,
): readonly B[] {
  const [first, ...rest] = blocks;
  const said = words(description);
  const lead = first?.content[0];
  if (
    !first ||
    !said ||
    !Array.isArray(lead) ||
    lead[0] !== "p" ||
    holdsMore(lead) ||
    words(plain(lead)) !== said
  )
    return blocks;
  const after = [{ ...first, content: first.content.slice(1) }, ...rest];
  return emptyIntro(after) ? blocks : after;
}
