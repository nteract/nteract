// @ts-check
import { fnv1a } from "./string-hash.mjs";

// Group sections for the Pages library: a presentation over the rows it has
// loaded (pageRow in listing.mjs), never a request of its own. Load more
// appends rows, and they join their groups. Groups keep the order their first
// row appears in, so the server's sort decides both the group order and the
// order within each group. Pure: callers pass the clock, locale and time zone.
import { toDate } from "./relative-time.mjs";

/**
 * @typedef {import("./relative-time.mjs").TimeInput} TimeInput
 * @typedef {import("./relative-time.mjs").TimeFormatOptions} TimeFormatOptions
 * @typedef {{ id: string; title: string; href: string }} LibraryRowProject
 * @typedef {{
 *   local?: boolean;
 *   shared?: boolean;
 *   project?: LibraryRowProject | null;
 *   activityAt?: TimeInput;
 *   [key: string]: unknown;
 * }} LibraryRowLike
 * @typedef {{
 *   key: string;
 *   label: string;
 *   projectId?: string;
 *   href?: string;
 * }} LibraryGroupHead
 * @typedef {{ accent: string; recency: number | null }} LibraryGroupAccent
 */

/**
 * @template T
 * @typedef {{
 *   key: string;
 *   label: string | null;
 *   rows: T[];
 *   projectId?: string;
 *   href?: string;
 * }} LibraryRowSection
 */

/** Rows only this browser holds (deviceRows) group on their own, first. */
export const DEVICE_GROUP = Object.freeze({ key: "device", label: "On this device" });
/** Owned rows outside any Project. */
export const ITEMS_GROUP = Object.freeze({ key: "items", label: "Your items" });
/** Rows shared with the account. They never reveal a Project. */
export const SHARED_GROUP = Object.freeze({ key: "shared", label: "Shared with you" });
/** Rows without a readable time. */
export const UNDATED_GROUP = Object.freeze({ key: "undated", label: "No date" });

const DAY = 24 * 60 * 60 * 1000;

/** The calendar day `date` falls on in `timeZone`, as a day number and its
 * year and month (1-12).
 * @param {Date} date
 * @param {string | undefined} timeZone
 * @returns {{ day: number; year: number; month: number }} */
function calendarDay(date, timeZone) {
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
 * @param {TimeInput} value
 * @param {TimeInput} [now]
 * @param {TimeFormatOptions} [options]
 * @returns {LibraryGroupHead}
 */
export function dateGroup(value, now = Date.now(), { locale, timeZone } = {}) {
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

/** The Project group for a row: its Project, Your items, Shared with you,
 * or On this device. A Project group carries its id and link.
 * @param {LibraryRowLike} row
 * @returns {LibraryGroupHead} */
export function projectGroup(row) {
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

/** How fresh a date group is, 0 (Today) to 5 (a year, or no date).
 * @param {string} key
 * @returns {number} */
function recency(key) {
  /** @type {Record<string, number>} */
  const fixed = { today: 0, yesterday: 1, week: 2, month: 3 };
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
 * @param {{ key?: string } | null | undefined} section
 * @returns {LibraryGroupAccent}
 */
export function groupAccent(section) {
  const key = section?.key ?? "";
  if (key === DEVICE_GROUP.key) return { accent: "device", recency: null };
  if (key === SHARED_GROUP.key) return { accent: "shared", recency: null };
  if (key === ITEMS_GROUP.key) return { accent: "items", recency: null };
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
 * @template {LibraryRowLike} T
 * @param {readonly T[]} rows
 * @param {import("../shared/routes.mjs").LibraryGroup | unknown} group
 * @param {TimeFormatOptions & { now?: TimeInput }} [options]
 * @returns {LibraryRowSection<T>[]}
 */
export function groupRows(rows, group, { now = Date.now(), locale, timeZone } = {}) {
  if (group !== "project" && group !== "date")
    return rows.length ? [{ key: "all", label: null, rows: [...rows] }] : [];
  /** @type {Map<string, LibraryRowSection<T>>} */
  const sections = new Map();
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
