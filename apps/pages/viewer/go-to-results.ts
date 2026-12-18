// What Go to lists while its field holds text (PagePicker.tsx, GoToPage.tsx):
// three groups, each showing its first rows until "Show all" expands it.
//
// State: `{ query, groups }`: the groups expanded for `query`. Typing
// anything else collapses them all.
//
// Events:
//   { type: "opened" }                Go to opened, with an empty field
//   { type: "typed", query }          the field's text changed
//   { type: "expand", query, group }  "Show all" chosen in `group`

export type GoToGroup = "titles" | "page" | "text";
export type GoToExpanded = { query: string; groups: readonly GoToGroup[] };
export type GoToExpandedEvent =
  | { type: "opened" }
  | { type: "typed"; query: string }
  | { type: "expand"; query: string; group: GoToGroup };

/** Rows a group shows before "Show all". */
export const GO_TO_GROUP_ROWS = 3;

const NONE: readonly GoToGroup[] = Object.freeze([]);

export const initialGoToExpanded = (): GoToExpanded => ({ query: "", groups: NONE });

/** The next state. Pure: returns `state` itself when the event changes nothing. */
export function goToExpandedTransition(
  state: GoToExpanded,
  event: GoToExpandedEvent | null | undefined,
): GoToExpanded {
  switch (event?.type) {
    case "opened":
      // Not `typed` with "": the same text typed after a reopen starts
      // collapsed, and `typed` keeps the state for an unchanged query.
      return state.query === "" && !state.groups.length ? state : initialGoToExpanded();
    case "typed":
      if (event.query === state.query) return state;
      return { query: event.query, groups: NONE };
    case "expand": {
      const groups = event.query === state.query ? state.groups : NONE;
      if (groups.includes(event.group)) return state;
      return { query: event.query, groups: [...groups, event.group] };
    }
    default:
      return state;
  }
}

/** Focus moves to row `index` of `group`, counted from 0. */
export type GoToExpandedEffect = { type: "focusRow"; group: GoToGroup; index: number };

/**
 * What runs once the new rows are on screen. "Show all" leaves the screen
 * when its group expands, so focus goes to the first row it revealed.
 */
export function goToExpandedEffects(
  previous: GoToExpanded,
  next: GoToExpanded,
  event: GoToExpandedEvent,
): GoToExpandedEffect[] {
  if (previous === next || event.type !== "expand") return [];
  return [{ type: "focusRow", group: event.group, index: GO_TO_GROUP_ROWS }];
}

/**
 * The rows of a group to draw: all of them once expanded, otherwise the first
 * GO_TO_GROUP_ROWS. `hidden` counts the rest, which "Show all" reveals.
 */
export function goToGroupRows<T>(
  rows: readonly T[],
  expanded: boolean,
): { rows: readonly T[]; total: number; hidden: number } {
  const shown = expanded ? rows : rows.slice(0, GO_TO_GROUP_ROWS);
  return { rows: shown, total: rows.length, hidden: rows.length - shown.length };
}

export type GoToTitle<P, J> = { kind: "page"; page: P } | { kind: "project"; project: J };

/** 0 when the title starts with the text, 1 when a word in it does, else 2. */
function rank(title: string, needle: string): number {
  const at = title.indexOf(needle);
  if (at === 0) return 0;
  for (let from = at; from !== -1; from = title.indexOf(needle, from + 1))
    if (!/[\p{L}\p{N}]/u.test(title[from - 1])) return 1;
  return 2;
}

/**
 * The Pages and Projects whose title holds `query`, best match first: a
 * title that starts with it, then one with a word that does, then the rest.
 * Within a rank Pages keep their order and come before Projects.
 */
export function goToTitles<
  P extends { title?: string | null },
  J extends { title?: string | null },
>(pages: readonly P[], projects: readonly J[], query: string): GoToTitle<P, J>[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const ranked: { rank: number; row: GoToTitle<P, J> }[] = [];
  const add = (title: string | null | undefined, row: GoToTitle<P, J>) => {
    const text = (title || "Untitled").toLocaleLowerCase();
    if (text.includes(needle)) ranked.push({ rank: rank(text, needle), row });
  };
  for (const page of pages) add(page.title, { kind: "page", page });
  for (const project of projects) add(project.title, { kind: "project", project });
  // Array.prototype.sort is stable, so equal ranks keep the order above.
  return ranked.sort((a, b) => a.rank - b.rank).map(({ row }) => row);
}
