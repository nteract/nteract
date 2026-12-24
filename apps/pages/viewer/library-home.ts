// What Home (/) shows: a presentation over the rows the library has loaded
// (pageRow in listing.ts) and the account's Projects (list_projects' first
// page), never a request of its own. Pure: the caller passes both, and says
// whether the listing reached its end.
//
// A listed Project carries no member count and no activity time of its own.
// What Home says about a Project:
// - Its Page count is the record's `page_count`, which list_projects gives
//   for a Project the account owns. Without one (another person's Project),
//   the loaded rows count it once the listing has no more to load, and only
//   for an owned Project. Otherwise the count is unknown, and Home shows none.
// - Its last activity is its newest loaded row's (rows arrive most recently
//   active first), or the Project record's own `updated_at` when that is
//   later or no row of it has loaded.
//
// Loose Pages are the account's own Pages in no Project. list_pages counts
// them (`loose_count`), so their count is exact once an answer carried it.
// An account with no Projects has nothing else to organize by: there Loose
// Pages is Home's main list, and Also changed keeps only what is not in it.
// Until list_projects answers, Home shows neither Projects nor Loose Pages,
// since it cannot tell which shape they take.
import { toDate } from "./relative-time.ts";
import { groupAccent } from "./library-groups.ts";
import { projectPath } from "../shared/routes.ts";

export type HomeRow = {
  id: string;
  held?: boolean;
  local?: boolean | string | null;
  shared?: boolean;
  activityAt?: string | null;
  project?: { id: string; title: string; href: string } | null;
  [key: string]: unknown;
};
export type HomeProjectInput = {
  project_id: string;
  title?: string | null;
  description?: string | null;
  role?: unknown;
  updated_at?: unknown;
  page_count?: unknown;
  [key: string]: unknown;
};
/** How many Pages a place holds, as far as the loaded rows tell. */
export type HomeCount = { count: number; exact: boolean };
export type HomeProject<T> = HomeCount & {
  id: string;
  title: string;
  href: string;
  /** groupAccent's accent for the Project, "1" to "6". */
  accent: string;
  activityAt: string | null;
  /** Someone else owns the Project: it is shared with this account. */
  shared: boolean;
  /** Its newest loaded Pages, for the cover. */
  previews: T[];
  /** The Project's description, where a cover shows it (/projects). */
  description?: string;
};
export type HomeSections<T> = {
  recent: T[];
  projects: HomeProject<T>[];
  projectTotal: number;
  /** Whether list_projects has answered: the Projects section shows. */
  projectsKnown: boolean;
  /**
   * `main`: the account has no Projects, so this is the list and not the
   * card. `more`: it holds more Pages than `rows`.
   */
  loose: (HomeCount & { rows: T[]; main: boolean; more: boolean }) | null;
  also: T[];
};

/** Jump back in's cards. */
export const HOME_RECENT = 5;
/** Project covers on Home; /projects lists the rest. */
export const HOME_PROJECTS = 8;
/** Page previews on one Project cover. */
export const HOME_COVER_PREVIEWS = 2;
/** Pages on the Loose Pages card. */
export const HOME_LOOSE = 4;
/** Pages in the Loose Pages list of an account with no Projects. */
export const HOME_LOOSE_LIST = 12;
/** Also changed's rows. */
export const HOME_ALSO = 7;
/** Pages in no Project. */
export const LOOSE_PAGES = "Loose Pages";

const time = (value: unknown): number =>
  (typeof value === "string" || typeof value === "number" ? toDate(value)?.getTime() : null) ??
  Number.NEGATIVE_INFINITY;

/**
 * Whether a row is a loose Page: the account's own, in no Project. A shared
 * row without a Project is someone else's Page, wherever they keep it.
 */
export const isLoose = (row: HomeRow): boolean => !row.project && !row.shared;

/** The later of two activity times; null when neither is one. */
export const laterActivity = (
  a: string | null | undefined,
  b: string | null | undefined,
): string | null => (time(b) > time(a) ? (b ?? null) : (a ?? null));

/**
 * A cover for each of `projects`, last active first, from the `rows` placed
 * in it. A tie keeps list_projects' order.
 */
export function projectCovers<T extends HomeRow>(
  rows: readonly T[],
  projects: readonly HomeProjectInput[] | null | undefined,
  complete = false,
): HomeProject<T>[] {
  const placed = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.project) continue;
    const list = placed.get(row.project.id);
    if (list) list.push(row);
    else placed.set(row.project.id, [row]);
  }
  return (projects ?? [])
    .map((project): HomeProject<T> => {
      const pages = placed.get(project.project_id) ?? [];
      const newest = pages.reduce<string | null>(
        (latest, row) => laterActivity(latest, row.activityAt),
        null,
      );
      const own = typeof project.updated_at === "string" ? project.updated_at : null;
      const shared = typeof project.role === "string" && project.role !== "owner";
      const listed =
        typeof project.page_count === "number" && Number.isSafeInteger(project.page_count)
          ? project.page_count
          : null;
      // The unfiltered listing does not promise every Page of a Project
      // someone else owns, so its rows never count one.
      const exact = listed !== null || (complete && !shared);
      return {
        id: project.project_id,
        title: project.title || "Untitled",
        href: projectPath(project.project_id),
        accent: groupAccent({ key: `project:${project.project_id}` }).accent,
        activityAt: laterActivity(newest, own),
        shared,
        // The two answers can be moments apart, so rows already loaded raise
        // a listed count, and a finished listing replaces it.
        count: !exact
          ? 0
          : complete && !shared
            ? pages.length
            : Math.max(listed ?? 0, pages.length),
        exact,
        previews: pages.slice(0, HOME_COVER_PREVIEWS),
      };
    })
    .map((project, index) => ({ project, index }))
    .sort((a, b) => time(b.project.activityAt) - time(a.project.activityAt) || a.index - b.index)
    .map(({ project }) => project);
}

/**
 * Home's sections from `rows` (in the listing's order, most recently active
 * first) and `projects`. `complete` says the listing has no more rows to
 * load, so the counts are exact. `looseTotal` is list_pages' `loose_count`
 * when an answer carried it. `projectsKnown` is false until list_projects
 * answers. Held rows (a shared row's place from the device cache) name
 * nothing and take no place here.
 */
export function homeSections<T extends HomeRow>(
  rows: readonly T[],
  projects: readonly HomeProjectInput[] | null | undefined,
  {
    complete = false,
    looseTotal = null,
    projectsKnown = true,
  }: { complete?: boolean; looseTotal?: number | null; projectsKnown?: boolean } = {},
): HomeSections<T> {
  const shown = rows.filter((row) => !row.held);
  const covers = projectCovers(shown, projects, complete);
  const loose = shown.filter(isLoose);
  // A Page made on this device and not yet listed is loose and uncounted.
  const count = Math.max(looseTotal ?? 0, loose.length);
  const main = projectsKnown && covers.length === 0;
  const looseRows = loose.slice(0, main ? HOME_LOOSE_LIST : HOME_LOOSE);
  const rest = shown.slice(HOME_RECENT);
  return {
    recent: shown.slice(0, HOME_RECENT),
    projects: covers.slice(0, HOME_PROJECTS),
    projectTotal: covers.length,
    projectsKnown,
    loose:
      projectsKnown && count > 0
        ? {
            count,
            exact: looseTotal !== null || complete,
            rows: looseRows,
            main,
            more: count > looseRows.length || (looseTotal === null && !complete),
          }
        : null,
    also: (main ? rest.filter((row) => !isLoose(row)) : rest).slice(0, HOME_ALSO),
  };
}

/**
 * "12 Pages", "1 Page", or "50+ Pages" for a floor (project-covers.ts).
 * Null when nothing is known: no row of the place has loaded and more could.
 */
export function pageCountLabel({ count, exact }: HomeCount): string | null {
  if (!exact && count === 0) return null;
  return `${count}${exact ? "" : "+"} ${count === 1 && exact ? "Page" : "Pages"}`;
}

/** The line beside the Projects heading. */
export const projectsCaption = (shown: number, total: number): string =>
  total > shown ? `${shown} of ${total}, last active first` : "Last active first";

/**
 * The rows whose previews Home draws, in reading order and once each, for
 * the card loader (PageCards.arrange).
 */
export function homePreviewRows<T extends HomeRow>(sections: HomeSections<T>): T[] {
  const seen = new Set<string>();
  return [
    ...sections.recent,
    ...sections.projects.flatMap((project) => project.previews),
    // The list draws no previews; the card does.
    ...(sections.loose && !sections.loose.main ? sections.loose.rows : []),
  ].filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}
