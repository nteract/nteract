// What Home (/) lists: a presentation over the rows the library has loaded
// (pageRow in listing.ts) and the account's Projects (list_projects' first
// page), never a request of its own. Pure: the caller passes both, and says
// whether the listing reached its end.
//
// Home is the top level of a drive: one list of the account's Projects and
// its loose Pages, mixed. A Page in a Project shows inside that Project's
// listing (routes.ts projectListingPath), not here.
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
// - How many of its Pages were active today, only when the loaded rows can
//   tell (homeEntries).
//
// Loose Pages are the account's own Pages in no Project. list_pages counts
// them (`loose_count`), so their count is exact once an answer carried it.
import { toDate } from "./relative-time.ts";
import { dateGroup, groupAccent, groupRows } from "./library-groups.ts";
import { LIBRARY_SORTS, projectListingPath } from "../shared/routes.ts";

type TimeInput = import("./relative-time.ts").TimeInput;
type TimeFormatOptions = import("./relative-time.ts").TimeFormatOptions;
type LibrarySort = import("../shared/routes.ts").LibrarySort;

export type HomeRow = {
  id: string;
  title?: string;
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
  /** The Project's listing (projectListingPath). */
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
/** One line of Home: a Project, or a loose Page. */
export type HomeEntry<T> =
  | {
      kind: "project";
      id: string;
      activityAt: string | null;
      project: HomeProject<T>;
      /** Its Pages that were active today; 0 when the loaded rows can't tell. */
      today: number;
    }
  | {
      kind: "page";
      id: string;
      activityAt: string | null;
      /** The row is a copy only this browser holds (pageRow `local`). */
      local: boolean;
      row: T;
    };
export type HomeSection<T> = import("./library-groups.ts").LibraryRowSection<HomeEntry<T>>;
export type HomeListing<T> = {
  /** The entries in the sort's order: under date headings for a dated sort,
   * otherwise one section with no label. */
  sections: HomeSection<T>[];
  /** How many Projects list_projects' first page named. */
  projects: number;
  /** The account's loose Pages. */
  loose: HomeCount;
};

/** Page previews on one Project cover. */
export const HOME_COVER_PREVIEWS = 2;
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
      const listed = project.page_count;
      // A finished listing counts an owned Project itself. It does not promise
      // every Page of a Project someone else owns, so its rows never count one.
      // The record's count can be older than the rows: fewer than have loaded
      // is out of date, and the count is unknown until the next answer.
      const count =
        complete && !shared
          ? pages.length
          : typeof listed === "number" && Number.isSafeInteger(listed) && listed >= pages.length
            ? listed
            : null;
      return {
        id: project.project_id,
        title: project.title || "Untitled",
        href: projectListingPath(project.project_id),
        accent: groupAccent({ key: `project:${project.project_id}` }).accent,
        activityAt: laterActivity(newest, own),
        shared,
        count: count ?? 0,
        exact: count !== null,
        previews: pages.slice(0, HOME_COVER_PREVIEWS),
      };
    })
    .map((project, index) => ({ project, index }))
    .sort((a, b) => time(b.project.activityAt) - time(a.project.activityAt) || a.index - b.index)
    .map(({ project }) => project);
}

const titleOrder = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/**
 * Home's list from `rows` (in the listing's order) and `projects`: every
 * Project and every loose Page as one entry, in `sort`'s order. Last
 * activity is newest first under date headings; a tie keeps Projects ahead
 * of Pages and each kind's own order. Title is one section, A to Z. A copy
 * only this browser holds leads the dated order under its own heading, as in
 * the library's list. `complete` says the listing has no more rows to load,
 * so the counts are exact. `looseTotal` is list_pages' `loose_count` when an
 * answer carried it. Held rows (a shared row's place from the device cache)
 * name nothing and take no place here.
 *
 * A Project's `today` counts its Pages active today, and is 0 unless that
 * count is whole. Under Last activity the listing arrives newest first, so
 * every Page active today has loaded once the listing is `complete` or a
 * listed row older than today has. Under any other sort the loaded rows are
 * no sample of today, and `today` is 0 until the listing is `complete`.
 */
export function homeEntries<T extends HomeRow>(
  rows: readonly T[],
  projects: readonly HomeProjectInput[] | null | undefined,
  {
    sort = LIBRARY_SORTS[0].value,
    now = Date.now(),
    complete = false,
    looseTotal = null,
    locale,
    timeZone,
  }: TimeFormatOptions & {
    sort?: LibrarySort;
    now?: TimeInput;
    complete?: boolean;
    looseTotal?: number | null;
  } = {},
): HomeListing<T> {
  const shown = rows.filter((row) => !row.held);
  const covers = projectCovers(shown, projects, complete);
  const dated = LIBRARY_SORTS.some((entry) => entry.value === sort && entry.dated);
  const isToday = (row: T) => dateGroup(row.activityAt, now, { locale, timeZone }).key === "today";
  // A copy only this browser holds is not in the listing's order.
  const todayWhole = complete || (dated && shown.some((row) => !row.local && !isToday(row)));
  const today = new Map<string, number>();
  if (todayWhole)
    for (const row of shown) {
      if (!row.project || !isToday(row)) continue;
      today.set(row.project.id, (today.get(row.project.id) ?? 0) + 1);
    }
  const loose = shown.filter(isLoose);
  const entries: HomeEntry<T>[] = [
    ...covers.map(
      (project): HomeEntry<T> => ({
        kind: "project",
        id: project.id,
        activityAt: project.activityAt,
        project,
        today: today.get(project.id) ?? 0,
      }),
    ),
    ...loose.map(
      (row): HomeEntry<T> => ({
        kind: "page",
        id: row.id,
        activityAt: row.activityAt ?? null,
        local: !!row.local,
        row,
      }),
    ),
  ];
  const name = (entry: HomeEntry<T>) =>
    entry.kind === "project" ? entry.project.title : (entry.row.title ?? "");
  const local = (entry: HomeEntry<T>) => entry.kind === "page" && entry.local;
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      dated
        ? Number(local(b.entry)) - Number(local(a.entry)) ||
          time(b.entry.activityAt) - time(a.entry.activityAt) ||
          a.index - b.index
        : titleOrder.compare(name(a.entry), name(b.entry)) || a.index - b.index,
    )
    .map(({ entry }) => entry);
  return {
    sections: groupRows(ordered, dated ? "date" : null, { now, locale, timeZone }),
    projects: covers.length,
    // A Page made on this device and not yet listed is loose and uncounted.
    loose: {
      count: Math.max(looseTotal ?? 0, loose.length),
      exact: looseTotal !== null || complete,
    },
  };
}

/**
 * Where the header's New menu makes a Page on a library screen that lists
 * `projectId` (null on any other screen), given the account's `projects`:
 * - "loose": no Project is listed. The Page is in no Project.
 * - "project": the account owns or edits the Project listed. The Page is
 *   made in it.
 * - "outside": the account may not add to the Project listed. The Page is
 *   in no Project, and the menu says so.
 * - "unknown": the Project listed is not among `projects`, because
 *   list_projects has not answered, failed, or its first page left the
 *   Project out. The menu offers no Page rather than guess the place.
 */
export function newPagePlace<P extends HomeProjectInput>(
  projectId: string | null | undefined,
  projects: readonly P[] | null | undefined,
): { kind: "loose" | "outside" | "unknown" } | { kind: "project"; project: P } {
  if (!projectId) return { kind: "loose" };
  const project = (projects ?? []).find((entry) => entry.project_id === projectId);
  if (!project) return { kind: "unknown" };
  return project.role === "owner" || project.role === "editor"
    ? { kind: "project", project }
    : { kind: "outside" };
}

/**
 * A Project's listing in Home's shape: each of the library's `sections`
 * (groupRows) with its rows as Page entries, in the order given. Held rows
 * name nothing and take no place, as on Home.
 */
export function pageSections<T extends HomeRow>(
  sections: readonly import("./library-groups.ts").LibraryRowSection<T>[],
): HomeSection<T>[] {
  return sections
    .map((section) => ({
      ...section,
      rows: section.rows
        .filter((row) => !row.held)
        .map(
          (row): HomeEntry<T> => ({
            kind: "page",
            id: row.id,
            activityAt: row.activityAt ?? null,
            local: !!row.local,
            row,
          }),
        ),
    }))
    .filter((section) => section.rows.length > 0);
}

/**
 * The line beside Home's name: "3 Projects · 12 Loose Pages". A part with
 * nothing to count is left out; null when both are.
 */
export function homeNote({ projects, loose }: Pick<HomeListing<unknown>, "projects" | "loose">) {
  const parts = [
    projects > 0 ? `${projects} ${projects === 1 ? "Project" : "Projects"}` : null,
    loose.count > 0
      ? `${loose.count}${loose.exact ? "" : "+"} ${loose.count === 1 && loose.exact ? "Loose Page" : LOOSE_PAGES}`
      : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * What a Project's line says under its name: "64 Pages · 8 updated today".
 * The count is left out while it is unknown, and the second part when no
 * Page of the Project was active today or the loaded rows can't tell
 * (homeEntries). Null when both are.
 */
export function projectLine(entry: Extract<HomeEntry<unknown>, { kind: "project" }>) {
  const parts = [
    pageCountLabel(entry.project),
    entry.today > 0 ? `${entry.today} updated today` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * "12 Pages", "1 Page", or "50+ Pages" for a floor (project-covers.ts).
 * Null when nothing is known: no row of the place has loaded and more could.
 */
export function pageCountLabel({ count, exact }: HomeCount): string | null {
  if (!exact && count === 0) return null;
  return `${count}${exact ? "" : "+"} ${count === 1 && exact ? "Page" : "Pages"}`;
}

/**
 * The rows whose previews Home's grid draws, in reading order and once
 * each, for the card loader (PageCards.arrange).
 */
export function homeCardRows<T extends HomeRow>(sections: readonly HomeSection<T>[]): T[] {
  const seen = new Set<string>();
  return sections
    .flatMap((section) => section.rows)
    .flatMap((entry) => (entry.kind === "project" ? entry.project.previews : [entry.row]))
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}
