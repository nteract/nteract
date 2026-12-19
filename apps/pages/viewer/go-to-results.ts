// What Go to lists (PagePicker.tsx, GoToPage.tsx). While its field holds
// text: three groups, each showing its first rows until "Show all" expands
// it. With the field empty (goToResting): the open Page's Project, then
// Recent, each a few rows.
//
// State: `{ query, groups }`: the groups expanded for `query` ("" for the
// empty field). Typing anything else collapses them all.
//
// Events:
//   { type: "opened" }                Go to opened, with an empty field
//   { type: "typed", query }          the field's text changed
//   { type: "expand", query, group }  "Show all" chosen in `group`

export type GoToGroup = "titles" | "page" | "text" | "project";
export type GoToExpanded = { query: string; groups: readonly GoToGroup[] };
export type GoToExpandedEvent =
  | { type: "opened" }
  | { type: "typed"; query: string }
  | { type: "expand"; query: string; group: GoToGroup };

/** Rows a group shows before "Show all". */
export const GO_TO_GROUP_ROWS = 3;
/** Rows the empty field's Project group shows before "Show all", and Recent
 * shows beside it. */
export const GO_TO_RESTING_ROWS = 5;
/** Rows Recent shows when the open Page is in no Project. */
export const GO_TO_RECENT_ALONE = 8;

/** How many rows `group` shows before "Show all". */
const firstRows = (group: GoToGroup) =>
  group === "project" ? GO_TO_RESTING_ROWS : GO_TO_GROUP_ROWS;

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
  return [{ type: "focusRow", group: event.group, index: firstRows(event.group) }];
}

/**
 * The rows of a group to draw: all of them once expanded, otherwise the first
 * `first` (GO_TO_GROUP_ROWS). `hidden` counts the rest, which "Show all"
 * reveals.
 */
export function goToGroupRows<T>(
  rows: readonly T[],
  expanded: boolean,
  first: number = GO_TO_GROUP_ROWS,
): { rows: readonly T[]; total: number; hidden: number } {
  const shown = expanded ? rows : rows.slice(0, first);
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

export type GoToRestingPage = { page_id: string; project_id?: string | null };
/** What a row of the empty field's groups says about its Page, at `now`:
 * when it was last active (`at`, epoch milliseconds, null when unknown), that
 * age in short ("5m", empty when unknown), and where the Page lives ("Your
 * items", a Project's title). main.tsx reads them as the library does. */
export type GoToFacts = { at: number | null; age: string; where: string };
/** A row of the empty field's groups: the Page, and the short fact at its
 * end. */
export type GoToRestingRow<P> = { page: P; detail: string };

/**
 * What Go to lists with its field empty, beside the open Page's own rows.
 *
 * - `project`: the open Page's Project's Pages (`project.pages`, its own
 *   listing; null while it loads), most recently active first, the first
 *   GO_TO_RESTING_ROWS until `expanded`. Each row ends in how long ago the
 *   Page was active. Null when the open Page is in no Project.
 * - `recent`: the account's most recently active Pages (`pages`, the
 *   picker's walk so far) outside that Project, without the open Page:
 *   GO_TO_RESTING_ROWS of them beside a Project group, GO_TO_RECENT_ALONE
 *   without one. Each row ends in where the Page lives and how long ago it
 *   was active. A Page of the Project never shows here, even past the
 *   Project group's first rows, so expanding that group moves nothing.
 *
 * Pages with no known time come last, in the order given. Pure: callers pass
 * the clock and `facts`.
 */
export function goToResting<P extends GoToRestingPage>({
  pages,
  project,
  currentId,
  expanded,
  facts,
  now,
}: {
  pages: readonly P[];
  project: { project_id: string; pages: readonly P[] | null } | null;
  currentId: string | null | undefined;
  expanded: boolean;
  facts: (page: P, now: number) => GoToFacts;
  now: number;
}): {
  project: { rows: readonly GoToRestingRow<P>[]; total: number; hidden: number } | null;
  recent: GoToRestingRow<P>[];
} {
  const known = new Map<P, GoToFacts>();
  const of = (page: P) => {
    let found = known.get(page);
    if (!found) known.set(page, (found = facts(page, now)));
    return found;
  };
  // Most recently active first; Array.prototype.sort is stable.
  const byActivity = (list: readonly P[]) =>
    [...list].sort((a, b) => {
      const [x, y] = [of(a).at, of(b).at];
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return y - x;
    });
  const inProject = project
    ? byActivity((project.pages ?? []).filter((page) => page.project_id === project.project_id))
    : [];
  const listed = new Set(inProject.map((page) => page.page_id));
  const group = goToGroupRows(inProject, expanded, GO_TO_RESTING_ROWS);
  const recent = byActivity(
    pages.filter(
      (page) =>
        page.page_id !== currentId &&
        !listed.has(page.page_id) &&
        !(project && page.project_id === project.project_id),
    ),
  ).slice(0, project ? GO_TO_RESTING_ROWS : GO_TO_RECENT_ALONE);
  return {
    project: project && {
      ...group,
      rows: group.rows.map((page) => ({ page, detail: of(page).age })),
    },
    recent: recent.map((page) => {
      const { age, where } = of(page);
      return { page, detail: age ? `${where} · ${age}` : where };
    }),
  };
}
