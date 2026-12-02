// @ts-check
/**
 * Location in the owner's Catalog.
 *
 * The owner's Catalog is the only record of where its Pages live. Page
 * objects store no location. Each owned entry (`page/<id>` while active or
 * pending, `trash/<id>` in Trash) stores:
 * - `parent_id`: another owned Page, or null for a root. A Project's
 *   top-level Pages are roots. On a trashed entry it is the restore hint:
 *   the parent the Page had when it was trashed;
 * - `position`: a fractional key among its siblings. Roots without
 *   `space_id` are the siblings of Your items; roots sharing a `space_id` are
 *   the siblings of that Project's top level;
 * - `space_id`: only on a root, naming the Project whose top level holds it;
 * - `restore_space_id`: only on a trashed entry that isn't a root. It is the
 *   Project the Page was in when it was trashed, for a restore whose parent
 *   is gone by then.
 *
 * A Project's content document has a `page/<id>` entry too (its title, quota
 * slot and index row live there), marked `project_content: <space_id>` and
 * without location fields. It is not a Page in the tree: the scan returns it
 * in `contents`, never in `entries`, so it can't be listed, moved, trashed or
 * given children. The Project's `space/<id>` record names it as
 * `document_id`.
 *
 * A Page's Project is derived by walking parents to the root with
 * model/location.mjs. Nothing else stores it. Every location write runs in
 * the Catalog's serial queue; these helpers read storage and never write.
 */
import { deriveLocation, positionAmong, siblingsOf, validPositionKey } from "../model/location.mjs";
import { listAll } from "./catalog.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../model/location.mjs").LocationEntry} LocationEntry
 * @typedef {"active" | "pending" | "trashed"} LocationEntryState
 * @typedef {{ space_id: string; state: LocationEntryState }} ProjectContentInfo
 * @typedef {{
 *   page_id?: string;
 *   parent_id?: string | null;
 *   position?: string;
 *   space_id?: string;
 *   restore_space_id?: string;
 *   project_content?: string;
 *   pending?: boolean;
 *   reservation?: unknown;
 *   [key: string]: unknown;
 * }} CatalogStoredPageEntry
 * @typedef {{ pending?: boolean; deletion?: unknown; [key: string]: unknown }} CatalogStoredSpaceEntry
 * @typedef {{
 *   page_id: string;
 *   state: LocationEntryState;
 *   parent_id: string | null;
 *   ancestors: string[];
 *   complete: boolean;
 *   space_id: string | null;
 *   content?: true;
 * }} LocationAnswer
 * @typedef {{
 *   entries: Map<string, LocationEntry>;
 *   contents: Map<string, ProjectContentInfo>;
 *   counts: Record<"page/" | "trash/", number>;
 * }} LocationScanResult
 */

/** Location entries by Page ID, for model/location.mjs. Reservation slots
 * are placeholders for a pending Trash or restore and are skipped: the Page's
 * real entry stays where it is until the Page applies the request.
 * @param {PagesDurableObjectStorage} storage
 * @returns {Promise<Map<string, LocationEntry>>}
 */
export async function locationEntries(storage) {
  return (await locationScan(storage)).entries;
}

/** The prefixes `locationScan` lists, with the state of an entry under each.
 * The Catalog's scan memo (catalog-scan-memo.mjs) drops its scan on any
 * write under these.
 * @type {readonly (readonly ["page/" | "trash/", "active" | "trashed"])[]}
 */
const SCANNED = [
  ["page/", "active"],
  ["trash/", "trashed"],
];
export const LOCATION_SCAN_PREFIXES = Object.freeze(SCANNED.map(([prefix]) => prefix));

/** Location entries, plus Project content documents and the number of keys
 * under each prefix that the scan read: `{ entries, contents, counts }`.
 * `contents` maps each content document ID to `{ space_id, state }`. A Page
 * listing uses the counts to check the Catalog's stored counts
 * (catalog-counts.mjs).
 * @param {PagesDurableObjectStorage} storage
 * @returns {Promise<LocationScanResult>}
 */
export async function locationScan(storage) {
  /** @type {{ entry: CatalogStoredPageEntry & { page_id: string }; state: LocationEntryState }[]} */
  const raw = [];
  /** @type {Record<"page/" | "trash/", number>} */
  const counts = { "page/": 0, "trash/": 0 };
  for (const [prefix, state] of SCANNED) {
    const listed = await listAll(storage, prefix);
    counts[prefix] = listed.size;
    for (const value of listed.values()) {
      const entry = /** @type {CatalogStoredPageEntry | undefined} */ (value);
      if (!entry?.page_id || entry.reservation) continue;
      raw.push({
        entry: /** @type {CatalogStoredPageEntry & { page_id: string }} */ (entry),
        state: entry.pending ? "pending" : state,
      });
    }
  }
  /** @type {Map<string, ProjectContentInfo>} */
  const contents = new Map();
  /** @type {Map<string, LocationEntry>} */
  const entries = new Map();
  for (const { entry, state } of raw) {
    if (typeof entry.project_content === "string") {
      contents.set(entry.page_id, { space_id: entry.project_content, state });
      continue;
    }
    const root = entry.parent_id === null || entry.parent_id === undefined;
    entries.set(entry.page_id, {
      page_id: entry.page_id,
      state,
      parent_id: entry.parent_id ?? null,
      position: /** @type {string} */ (entry.position),
      ...(root && entry.space_id && { space_id: entry.space_id }),
      ...(entry.restore_space_id && { restore_space_id: entry.restore_space_id }),
    });
  }
  return { entries, contents, counts };
}

/** The Project a Page is in, or null for Your items. A trashed Page whose
 * parent chain is broken uses the Project it recorded when it was trashed.
 * @param {Map<string, LocationEntry>} entries
 * @param {string} pageId
 * @returns {string | null}
 */
export function projectOf(entries, pageId) {
  const derived = deriveLocation(entries, pageId);
  if (derived.ok) return derived.space_id;
  return entries.get(pageId)?.restore_space_id ?? null;
}

/** What the internal location route answers for one Page or content
 * document: IDs only. `ancestors` is nearest first; `complete` says it
 * reaches a root. `content: true` marks a Project's content document, whose
 * Project is `space_id`.
 * @param {Map<string, LocationEntry>} entries
 * @param {string} pageId
 * @param {Map<string, ProjectContentInfo>} [contents]
 * @returns {LocationAnswer | null}
 */
export function locationAnswer(entries, pageId, contents = new Map()) {
  const content = contents.get(pageId);
  if (content)
    return {
      page_id: pageId,
      state: content.state,
      parent_id: null,
      ancestors: [],
      complete: true,
      space_id: content.space_id,
      content: true,
    };
  const entry = entries.get(pageId);
  if (!entry) return null;
  const derived = deriveLocation(entries, pageId);
  return {
    page_id: pageId,
    state: entry.state,
    parent_id: entry.parent_id,
    ancestors: derived.ok ? derived.ancestors : [],
    complete: derived.ok,
    space_id: projectOf(entries, pageId),
  };
}

/** Active children of `parentId`, in sibling order.
 * @param {Map<string, LocationEntry>} entries
 * @param {string | null} parentId
 * @returns {string[]}
 */
export const childrenOf = (entries, parentId) =>
  siblingsOf(entries, parentId, undefined)
    .filter((/** @type {LocationEntry} */ entry) => entry.state === "active")
    .map((/** @type {LocationEntry} */ entry) => entry.page_id);

/** A Page's location as tools show it: nothing for a root in Your items.
 * @param {Map<string, LocationEntry>} entries
 * @param {string} pageId
 * @returns {{ space_id?: string | null; parent_id?: string | null; position?: string }}
 */
export function publicLocation(entries, pageId) {
  const entry = entries.get(pageId);
  const spaceId = projectOf(entries, pageId);
  if (!entry || (!spaceId && !entry.parent_id)) return {};
  return {
    space_id: spaceId,
    parent_id: entry.parent_id,
    position: entry.position,
  };
}

/** The receipt fields a create or restore reports for its Page.
 * @param {Map<string, LocationEntry>} entries
 * @param {string} pageId
 * @returns {{ space_id?: string | null; parent_id?: string | null }}
 */
export function receiptLocation(entries, pageId) {
  const { position: _position, ...location } = publicLocation(entries, pageId);
  return location;
}

/** Siblings a new Page joins: children of `parentId`, or for null the roots
 * of Project `spaceId` (Your items when null). An entry whose stored key
 * isn't a fractional key can't anchor a new one and is skipped.
 * @param {Map<string, LocationEntry>} entries
 * @param {string | null} parentId
 * @param {string | undefined} excludeId
 * @param {string | null} [spaceId]
 * @returns {LocationEntry[]}
 */
const siblingsAt = (entries, parentId, excludeId, spaceId = null) =>
  siblingsOf(entries, parentId, excludeId, spaceId).filter((/** @type {LocationEntry} */ entry) =>
    validPositionKey(entry.position),
  );

/** A key after every sibling, and the siblings' new keys when ties had to be
 * repaired (`{ page_id: key }`).
 * @param {Map<string, LocationEntry>} entries
 * @param {string | null} parentId
 * @param {string | undefined} excludeId
 * @param {string | null} [spaceId]
 * @returns {{ position: string; rekeyed: Record<string, string> }}
 */
export function appendPosition(entries, parentId, excludeId, spaceId = null) {
  const placed = positionAmong(siblingsAt(entries, parentId, excludeId, spaceId), "last");
  if (!placed.ok) throw new Error(placed.code);
  return { position: placed.position, rekeyed: placed.rekeyed };
}

/** Whether Project `spaceId` is live in this Catalog: recorded, not still
 * being created, and not being deleted.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} spaceId
 * @returns {Promise<boolean>}
 */
export async function projectLive(storage, spaceId) {
  const space = /** @type {CatalogStoredSpaceEntry | undefined} */ (
    await storage.get(`space/${spaceId}`)
  );
  return !!space && !space.pending && !space.deletion;
}

/** Whether any owned Page is in Project `spaceId`: active, still being
 * created, or in Trash. The Project's content document is not a Page.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} spaceId
 * @returns {Promise<boolean>}
 */
export async function projectHoldsPages(storage, spaceId) {
  const { entries } = await locationScan(storage);
  for (const pageId of entries.keys()) if (projectOf(entries, pageId) === spaceId) return true;
  return false;
}

/** Whether an owned Page can hold children: created, not in Trash, and not
 * leaving for Trash.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} parentId
 * @returns {Promise<boolean>}
 */
export async function parentActive(storage, parentId) {
  if (await storage.get(`trash/${parentId}`)) return false;
  const parent = /** @type {CatalogStoredPageEntry | undefined} */ (
    await storage.get(`page/${parentId}`)
  );
  // A Project content document is not a Page in the tree: no children.
  return !!parent && !parent.pending && !parent.reservation && !parent.project_content;
}

/** The stored location fields of `entry`, unchanged: an entry this Catalog
 * keeps where it is.
 * @param {CatalogStoredPageEntry} entry
 * @returns {Record<string, unknown>}
 */
const storedLocation = (entry) =>
  Object.fromEntries(
    ["parent_id", "position", "space_id", "project_content"]
      .filter((field) => field in entry)
      .map((field) => [field, entry[field]]),
  );

/**
 * Where a restore puts a Page: under its recorded parent while that parent
 * is active, otherwise at the top level of its Project while the Project
 * exists, otherwise at the top level of Your items. Returns the entry's
 * location fields, `{ parent_id, position, space_id? }`, and `rekeyed`
 * siblings. An already active Page, or a Project content document, keeps its
 * stored fields.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} pageId
 * @returns {Promise<{ location: Record<string, unknown>; rekeyed: Record<string, string> }>}
 */
export async function restoreTarget(storage, pageId) {
  const { entries, contents } = await locationScan(storage);
  if (contents.has(pageId)) {
    const stored = /** @type {CatalogStoredPageEntry | undefined} */ (
      await storage.get(`page/${pageId}`)
    );
    return { location: stored ? storedLocation(stored) : {}, rekeyed: {} };
  }
  const entry = entries.get(pageId);
  if (!entry) return { location: {}, rekeyed: {} };
  const keep = {
    parent_id: entry.parent_id,
    position: entry.position,
    ...(entry.space_id && { space_id: entry.space_id }),
  };
  if (entry.state !== "trashed") return { location: keep, rekeyed: {} };
  /**
   * @param {string | null} parentId
   * @param {string | null} [spaceId]
   * @returns {{ location: Record<string, unknown>; rekeyed: Record<string, string> }}
   */
  const placeUnder = (parentId, spaceId = null) => {
    const root = parentId === null && spaceId ? { space_id: spaceId } : {};
    // A sibling created while this Page was in Trash may hold its old key.
    const taken =
      entry.parent_id !== parentId ||
      (parentId === null && (entry.space_id ?? null) !== spaceId) ||
      siblingsOf(entries, parentId, pageId, spaceId).some(
        (/** @type {LocationEntry} */ sibling) => sibling.position === entry.position,
      );
    if (!taken)
      return { location: { parent_id: parentId, position: entry.position, ...root }, rekeyed: {} };
    const { position, rekeyed } = appendPosition(entries, parentId, pageId, spaceId);
    return { location: { parent_id: parentId, position, ...root }, rekeyed };
  };
  if (entry.parent_id && (await parentActive(storage, entry.parent_id)))
    return placeUnder(entry.parent_id);
  let spaceId = entry.parent_id ? projectOf(entries, pageId) : (entry.space_id ?? null);
  if (spaceId && !(await projectLive(storage, spaceId))) spaceId = null;
  return placeUnder(null, spaceId);
}

/** Puts that give `rekeyed` siblings their new keys, keeping the rest of
 * each stored entry.
 * @param {PagesDurableObjectStorage} storage
 * @param {Record<string, string>} rekeyed
 * @returns {Promise<Record<string, CatalogStoredPageEntry>>}
 */
export async function rekeyedEntries(storage, rekeyed) {
  /** @type {Record<string, CatalogStoredPageEntry>} */
  const puts = {};
  for (const [pageId, position] of Object.entries(rekeyed)) {
    const entry = /** @type {CatalogStoredPageEntry | undefined} */ (
      await storage.get(`page/${pageId}`)
    );
    if (entry && !entry.reservation) puts[`page/${pageId}`] = { ...entry, position };
  }
  return puts;
}

/** Puts that set each trashed Page's `restore_space_id` to `spaceId`, or
 * drop it when `spaceId` is null: a move carries trashed sub-pages to a new
 * container, and a later restore whose parent is gone lands there.
 * @param {PagesDurableObjectStorage} storage
 * @param {readonly string[]} pageIds
 * @param {string | null} spaceId
 * @returns {Promise<Record<string, CatalogStoredPageEntry>>}
 */
export async function movedTrashEntries(storage, pageIds, spaceId) {
  /** @type {Record<string, CatalogStoredPageEntry>} */
  const puts = {};
  for (const pageId of pageIds) {
    const entry = /** @type {CatalogStoredPageEntry | undefined} */ (
      await storage.get(`trash/${pageId}`)
    );
    if (!entry || entry.reservation) continue;
    const { restore_space_id: _old, ...kept } = entry;
    puts[`trash/${pageId}`] = spaceId ? { ...kept, restore_space_id: spaceId } : kept;
  }
  return puts;
}
