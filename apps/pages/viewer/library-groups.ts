import { fnv1a } from "./string-hash.ts";

// Group sections for the Pages library: a presentation over the rows it has
// loaded (pageRow in listing.ts), never a request of its own. Load more
// appends rows, and they join their groups. Groups keep the order their first
// row appears in, so the server's sort decides both the group order and the
// order within each group. Pure: callers pass the clock, locale and time zone.
import { toDate } from "./relative-time.ts";

export type TimeInput = import("./relative-time.ts").TimeInput;
export type TimeFormatOptions = import("./relative-time.ts").TimeFormatOptions;
export type LibraryRowProject = { id: string; title: string; href: string };
export type LibraryRowOwner = { key: string; name: string; picture: string | null };
export type LibraryRowLike = {
  local?: boolean | string | null;
  shared?: boolean;
  held?: boolean;
  owner?: LibraryRowOwner | null;
  project?: LibraryRowProject | null;
  activityAt?: TimeInput;
  [key: string]: unknown;
};
export type LibraryGroupHead = {
  key: string;
  label: string;
  projectId?: string;
  href?: string;
};
export type LibraryGroupAccent = { accent: string; recency: number | null };

export type LibraryRowSection<T> = {
  key: string;
  label: string | null;
  rows: T[];
  projectId?: string;
  href?: string;
  /** The person whose Pages these are (ownerSections). A null name is an
   * owner the host did not name. */
  owner?: { name: string | null; picture: string | null };
  /** When the section's most recently changed row changed, in epoch
   * milliseconds, or null when no row has a readable time (ownerSections). */
  newest?: number | null;
};

/** Rows only this browser holds (deviceRows) group on their own, first. */
export const DEVICE_GROUP = Object.freeze({ key: "device", label: "On this device" });
/** Owned rows outside any Project. */
export const ITEMS_GROUP = Object.freeze({ key: "items", label: "Loose Pages" });
/** Rows shared with the account. They never reveal a Project. */
export const SHARED_GROUP = Object.freeze({ key: "shared", label: "Shared with you" });
/** What an owner the host did not name is called. */
export const SOMEONE = "Someone";
/** Shared rows whose owner the host did not name. Such a row carries no owner
 * key, so the rows of every unnamed owner share this one group. */
export const OTHER_OWNERS_GROUP = Object.freeze({ key: "owner", label: SOMEONE });
/** Held shared slots: places with nothing in them yet, under no heading. */
export const HELD_GROUP = Object.freeze({ key: "held", label: null });
/** Rows without a readable time. */
export const UNDATED_GROUP = Object.freeze({ key: "undated", label: "No date" });

const DAY = 24 * 60 * 60 * 1000;

/**
 * The calendar day `date` falls on in `timeZone`, as a day number and its
 * year and month (1-12).
 */
function calendarDay(
  date: Date,
  timeZone: string | undefined,
): { day: number; year: number; month: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return {
    day: Date.UTC(parts.year, parts.month - 1, parts.day) / DAY,
    year: parts.year,
    month: parts.month,
  };
}

/**
 * The date group for `value` seen at `now`, by calendar day in `timeZone`:
 * Today, Yesterday, Previous 7 days, Previous 30 days, then each month of
 * the last year ("October 2026"), then each year ("2025"). A time after
 * `now` (clock skew) counts as today.
 */
export function dateGroup(
  value: TimeInput,
  now: TimeInput = Date.now(),
  { locale, timeZone }: TimeFormatOptions = {},
): LibraryGroupHead {
  const date = toDate(value);
  const at = toDate(now);
  if (!date || !at) return UNDATED_GROUP;
  const then = calendarDay(date, timeZone);
  const today = calendarDay(at, timeZone);
  const days = today.day - then.day;
  if (days <= 0) return { key: "today", label: "Today" };
  if (days === 1) return { key: "yesterday", label: "Yesterday" };
  if (days <= 7) return { key: "week", label: "Previous 7 days" };
  if (days <= 30) return { key: "month", label: "Previous 30 days" };
  const months = today.year * 12 + today.month - (then.year * 12 + then.month);
  if (months < 12) {
    // Noon UTC on the 15th names the month in any time zone.
    const label = new Intl.DateTimeFormat(locale, {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(then.year, then.month - 1, 15, 12)));
    return { key: `m:${then.year}-${String(then.month).padStart(2, "0")}`, label };
  }
  return { key: `y:${then.year}`, label: String(then.year) };
}

/**
 * The Project group for a row: its Project, Your items, Shared with you,
 * or On this device. A Project group carries its id and link.
 */
export function projectGroup(row: LibraryRowLike): LibraryGroupHead {
  if (row.local) return DEVICE_GROUP;
  if (row.shared) return SHARED_GROUP;
  if (row.project)
    return {
      key: `project:${row.project.id}`,
      label: row.project.title,
      projectId: row.project.id,
      href: row.project.href,
    };
  return ITEMS_GROUP;
}

/** How many accents Project groups share: --chart-1 to --chart-6 (style.css). */
export const PROJECT_ACCENTS = 6;

/**
 * How fresh a date group is, 0 (Today) to 5 (a year, or no date).
 */
function recency(key: string): number {
  const fixed: Record<string, number> = { today: 0, yesterday: 1, week: 2, month: 3 };
  if (key in fixed) return fixed[key];
  return key.startsWith("m:") ? 4 : 5;
}

/**
 * The accent a section's heading wears, as `{ accent, recency }` for its
 * data attributes. A Project hashes its group key (which holds the Project
 * ID, never the title) to one of PROJECT_ACCENTS, so it keeps its color across
 * renames, sessions and browsers. Shared with you, On this device and Your
 * items have fixed accents of their own. Date groups share one neutral accent
 * that fades with age (`recency`), so color never suggests that two dates are
 * different kinds of thing. The label always names the group; the accent only
 * helps the eye find it again.
 */
export function groupAccent(section: { key?: string } | null | undefined): LibraryGroupAccent {
  const key = section?.key ?? "";
  if (key === DEVICE_GROUP.key) return { accent: "device", recency: null };
  if (key === SHARED_GROUP.key) return { accent: "shared", recency: null };
  if (key === ITEMS_GROUP.key) return { accent: "items", recency: null };
  if (key === OTHER_OWNERS_GROUP.key || key.startsWith("owner:"))
    return { accent: "owner", recency: null };
  if (key.startsWith("project:"))
    return { accent: String((fnv1a(key) % PROJECT_ACCENTS) + 1), recency: null };
  return { accent: "date", recency: recency(key) };
}

/**
 * `rows` in sections for `group` ("project", "date" or null). Each section is
 * `{ key, label, rows }`, plus `projectId` and `href` for a Project. With no
 * grouping there is one section whose label is null. Rows from this device
 * form their own section in every grouping; the library lists them first, so
 * that section leads.
 */
export function groupRows<T extends LibraryRowLike>(
  rows: readonly T[],
  group: import("../shared/routes.ts").LibraryGroup | unknown,
  { now = Date.now(), locale, timeZone }: TimeFormatOptions & { now?: TimeInput } = {},
): LibraryRowSection<T>[] {
  if (group !== "project" && group !== "date")
    return rows.length ? [{ key: "all", label: null, rows: [...rows] }] : [];

  const sections: Map<string, LibraryRowSection<T>> = new Map();
  for (const row of rows) {
    const head =
      group === "project"
        ? projectGroup(row)
        : row.local
          ? DEVICE_GROUP
          : dateGroup(row.activityAt, now, { locale, timeZone });
    let section = sections.get(head.key);
    if (!section) {
      section = { ...head, rows: [] };
      sections.set(head.key, section);
    }
    section.rows.push(row);
  }
  return [...sections.values()];
}

const timeOf = (value: TimeInput): number => toDate(value)?.getTime() ?? -Infinity;

/**
 * Shared rows in one section per owner (`owner:<key>`), each with the
 * owner's name and picture and the time of its newest change. Rows keep the
 * listing's order inside a section, so the sort orders each owner's Pages.
 * Sections order by their most recently changed row, whatever the sort;
 * owners that tie keep the order their first rows came in. An owner's name
 * and picture are those of their most recently changed row. Rows with no
 * named owner follow in one "Someone" section with no name or picture, and
 * held slots lead under no heading. Load more appends rows, so a section's
 * place can change as its rows arrive.
 */
export function ownerSections<T extends LibraryRowLike>(
  rows: readonly T[],
): LibraryRowSection<T>[] {
  const held: T[] = [];
  const others: T[] = [];
  const owners: Map<string, { section: LibraryRowSection<T>; latest: number }> = new Map();
  for (const row of rows) {
    if (row.held) held.push(row);
    else if (!row.owner) others.push(row);
    else {
      const key = `owner:${row.owner.key}`;
      const at = timeOf(row.activityAt);
      const { name, picture } = row.owner;
      const group = owners.get(key);
      if (!group)
        owners.set(key, {
          section: { key, label: name, rows: [row], owner: { name, picture } },
          latest: at,
        });
      else {
        group.section.rows.push(row);
        if (at > group.latest) {
          group.latest = at;
          group.section.label = name;
          group.section.owner = { name, picture };
        }
      }
    }
  }
  const newest = (latest: number) => (Number.isFinite(latest) ? latest : null);
  return [
    ...(held.length ? [{ ...HELD_GROUP, rows: held }] : []),
    ...[...owners.values()]
      .sort((a, b) => b.latest - a.latest)
      .map(({ section, latest }) => ({ ...section, newest: newest(latest) })),
    ...(others.length
      ? [
          {
            ...OTHER_OWNERS_GROUP,
            rows: others,
            owner: { name: null, picture: null },
            newest: newest(Math.max(...others.map((row) => timeOf(row.activityAt)))),
          },
        ]
      : []),
  ];
}

/**
 * The accent a person's avatar wears when they have no picture: one of
 * PROJECT_ACCENTS by their section's key, so a person keeps their color
 * across visits. Null for the unnamed, who get a neutral avatar.
 */
export const personAccent = (section: {
  key: string;
  owner?: { name: string | null } | null;
}): string | null =>
  section.owner?.name ? String((fnv1a(section.key) % PROJECT_ACCENTS) + 1) : null;

/**
 * How many groups of people `sections` (ownerSections) holds: one for each
 * named owner, and one for the unnamed, who can't be told apart.
 */
export const peopleCount = (sections: readonly { owner?: unknown }[]): number =>
  sections.filter((section) => section.owner).length;

/** What Shared with you's head says of a complete list: "9 Pages · 3 people". */
export const sharedNote = (pages: number, people: number): string =>
  `${pages} ${pages === 1 ? "Page" : "Pages"} · ${people} ${people === 1 ? "person" : "people"}`;

/**
 * What a person's table or list group says of its `count` loaded Pages.
 * `matches` is a search: the rows are the matches the list shows, not all
 * the person shared, so it claims nothing about sharing. `floor` is a list
 * with more rows to load: the count is "at least". `lead` and `tail` are the
 * words a phone's table leaves out; the floor is in neither.
 */
export function personCount(
  count: number,
  { matches = false, floor = false }: { matches?: boolean; floor?: boolean } = {},
): { lead: string; count: string; tail: string } {
  const least = floor ? "at least " : "";
  if (matches)
    return { lead: "", count: `${least}${count} ${count === 1 ? "match" : "matches"}`, tail: "" };
  return {
    lead: "shared ",
    count: `${least}${count} ${count === 1 ? "Page" : "Pages"}`,
    tail: " with you",
  };
}

/** What a person's table calls them in its controls: their first name. */
export const firstName = (name: string | null | undefined): string =>
  name?.trim().split(/\s+/u)[0] || SOMEONE;

/**
 * How a person's table lays out its Pages (LibraryList.tsx PersonTables):
 * `wide` is four cards a row beside the person, `medium` three a row under
 * them, `phone` one row a Page.
 */
export type PersonLayout = "wide" | "medium" | "phone";
/** How many of a person's Pages show before the rest fold: two rows of
 * cards, or three rows on a phone. */
export const PERSON_FOLD: Readonly<Record<PersonLayout, number>> = Object.freeze({
  wide: 8,
  medium: 6,
  phone: 3,
});

/**
 * A person's table over `total` loaded Pages: how many show, and what the
 * control that shows the rest says, or null when every Page shows. A phone
 * counts what is hidden ("Show 2 more from Dana"); cards count the whole
 * table ("Show all 17 from Dana"). Until the list is `complete`, `total` is
 * a floor, so every layout counts what is hidden and none says "all".
 */
export function personFold(
  total: number,
  layout: PersonLayout,
  {
    expanded = false,
    name = null,
    complete = true,
  }: { expanded?: boolean; name?: string | null; complete?: boolean } = {},
): { shown: number; more: string | null } {
  const limit = PERSON_FOLD[layout];
  if (expanded || total <= limit) return { shown: total, more: null };
  const from = `from ${firstName(name)}`;
  return {
    shown: limit,
    more:
      layout === "phone" || !complete
        ? `Show ${total - limit} more ${from}`
        : `Show all ${total} ${from}`,
  };
}
