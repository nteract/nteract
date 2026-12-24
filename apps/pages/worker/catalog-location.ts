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
 * model/location.ts. Nothing else stores it. Every location write runs in
 * the Catalog's serial queue; these helpers read storage and never write.
 */
import { deriveLocation, positionAmong, siblingsOf, validPositionKey } from "../model/location.ts";
import { listAll } from "./catalog.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type LocationEntry = import("../model/location.ts").LocationEntry;
export type LocationEntryState = "active" | "pending" | "trashed";
export type ProjectContentInfo = { space_id: string; state: LocationEntryState };
export type CatalogStoredPageEntry = {
  page_id?: string;
  parent_id?: string | null;
  position?: string;
  space_id?: string;
  restore_space_id?: string;
  project_content?: string;
  pending?: boolean;
  reservation?: unknown;
  [key: string]: unknown;
};
export type CatalogStoredSpaceEntry = {
  pending?: boolean;
  deletion?: unknown;
  [key: string]: unknown;
};
export type LocationAnswer = {
  page_id: string;
  state: LocationEntryState;
  parent_id: string | null;
  ancestors: string[];
  complete: boolean;
  space_id: string | null;
  content?: true;
};
export type LocationScanResult = {
  entries: Map<string, LocationEntry>;
  contents: Map<string, ProjectContentInfo>;
  counts: Record<"page/" | "trash/", number>;
};

/**
 * Location entries by Page ID, for model/location.ts. Reservation slots
 * are placeholders for a pending Trash or restore and are skipped: the Page's
 * real entry stays where it is until the Page applies the request.
 */
export async function locationEntries(
  storage: PagesDurableObjectStorage,
): Promise<Map<string, LocationEntry>> {
  return (await locationScan(storage)).entries;
}

/**
 * The prefixes `locationScan` lists, with the state of an entry under each.
 * The Catalog's scan memo (catalog-scan-memo.ts) drops its scan on any
 * write under these.
 */
const SCANNED: readonly (readonly ["page/" | "trash/", "active" | "trashed"])[] = [
  ["page/", "active"],
  ["trash/", "trashed"],
];
export const LOCATION_SCAN_PREFIXES = Object.freeze(SCANNED.map(([prefix]) => prefix));

/**
 * Location entries, plus Project content documents and the number of keys
 * under each prefix that the scan read: `{ entries, contents, counts }`.
 * `contents` maps each content document ID to `{ space_id, state }`. A Page
 * listing uses the counts to check the Catalog's stored counts
 * (catalog-counts.ts).
 */
export async function locationScan(
  storage: PagesDurableObjectStorage,
): Promise<LocationScanResult> {
  const raw: { entry: CatalogStoredPageEntry & { page_id: string }; state: LocationEntryState }[] =
    [];

  const counts: Record<"page/" | "trash/", number> = { "page/": 0, "trash/": 0 };
  for (const [prefix, state] of SCANNED) {
    const listed = await listAll(storage, prefix);
    counts[prefix] = listed.size;
    for (const value of listed.values()) {
      const entry = value as CatalogStoredPageEntry | undefined;
      if (!entry?.page_id || entry.reservation) continue;
      raw.push({
        entry: entry as CatalogStoredPageEntry & { page_id: string },
        state: entry.pending ? "pending" : state,
      });
    }
  }

  const contents: Map<string, ProjectContentInfo> = new Map();

  const entries: Map<string, LocationEntry> = new Map();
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
      position: entry.position as string,
      ...(root && entry.space_id && { space_id: entry.space_id }),
      ...(entry.restore_space_id && { restore_space_id: entry.restore_space_id }),
    });
  }
  return { entries, contents, counts };
}

/**
 * The Project a Page is in, or null for Your items. A trashed Page whose
 * parent chain is broken uses the Project it recorded when it was trashed.
 */
export function projectOf(entries: Map<string, LocationEntry>, pageId: string): string | null {
  const derived = deriveLocation(entries, pageId);
  if (derived.ok) return derived.space_id;
  return entries.get(pageId)?.restore_space_id ?? null;
}

export type PlacedCounts = { loose: number; projects: ReadonlyMap<string, number> };

// One tally for each held scan: a write that could change it drops the scan.
const placed = new WeakMap<object, PlacedCounts>();

/**
 * How many of this account's active Pages are in each of its Projects, and
 * how many are in none (`loose`), at any depth. `token` names the held scan
 * `entries` came from (catalog-scan-memo.ts). Listings answer `loose` as
 * list_pages' `loose_count` and `projects` as list_projects' `page_count`.
 */
export function placedCounts(token: object, entries: Map<string, LocationEntry>): PlacedCounts {
  const kept = placed.get(token);
  if (kept) return kept;
  let loose = 0;
  const projects = new Map<string, number>();
  for (const [pageId, entry] of entries) {
    if (entry.state !== "active") continue;
    const project = projectOf(entries, pageId);
    if (project === null) loose += 1;
    else projects.set(project, (projects.get(project) ?? 0) + 1);
  }
  const counts = { loose, projects };
  placed.set(token, counts);
  return counts;
}

/**
 * What the internal location route answers for one Page or content
 * document: IDs only. `ancestors` is nearest first; `complete` says it
 * reaches a root. `content: true` marks a Project's content document, whose
 * Project is `space_id`.
 */
export function locationAnswer(
  entries: Map<string, LocationEntry>,
  pageId: string,
  contents: Map<string, ProjectContentInfo> = new Map(),
): LocationAnswer | null {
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

/**
 * Active children of `parentId`, in sibling order.
 */
export const childrenOf = (
  entries: Map<string, LocationEntry>,
  parentId: string | null,
): string[] =>
  siblingsOf(entries, parentId, undefined)
    .filter((entry: LocationEntry) => entry.state === "active")
    .map((entry: LocationEntry) => entry.page_id);

/**
 * A Page's location as tools show it: nothing for a root in Your items.
 */
export function publicLocation(
  entries: Map<string, LocationEntry>,
  pageId: string,
): { space_id?: string | null; parent_id?: string | null; position?: string } {
  const entry = entries.get(pageId);
  const spaceId = projectOf(entries, pageId);
  if (!entry || (!spaceId && !entry.parent_id)) return {};
  return {
    space_id: spaceId,
    parent_id: entry.parent_id,
    position: entry.position,
  };
}

/**
 * The receipt fields a create or restore reports for its Page.
 */
export function receiptLocation(
  entries: Map<string, LocationEntry>,
  pageId: string,
): { space_id?: string | null; parent_id?: string | null } {
  const { position: _position, ...location } = publicLocation(entries, pageId);
  return location;
}

/**
 * Siblings a new Page joins: children of `parentId`, or for null the roots
 * of Project `spaceId` (Your items when null). An entry whose stored key
 * isn't a fractional key can't anchor a new one and is skipped.
 */
const siblingsAt = (
  entries: Map<string, LocationEntry>,
  parentId: string | null,
  excludeId: string | undefined,
  spaceId: string | null = null,
): LocationEntry[] =>
  siblingsOf(entries, parentId, excludeId, spaceId).filter((entry: LocationEntry) =>
    validPositionKey(entry.position),
  );

/**
 * A key after every sibling, and the siblings' new keys when ties had to be
 * repaired (`{ page_id: key }`).
 */
export function appendPosition(
  entries: Map<string, LocationEntry>,
  parentId: string | null,
  excludeId: string | undefined,
  spaceId: string | null = null,
): { position: string; rekeyed: Record<string, string> } {
  const placed = positionAmong(siblingsAt(entries, parentId, excludeId, spaceId), "last");
  if (!placed.ok) throw new Error(placed.code);
  return { position: placed.position, rekeyed: placed.rekeyed };
}

/**
 * Whether Project `spaceId` is live in this Catalog: recorded, not still
 * being created, and not being deleted.
 */
export async function projectLive(
  storage: PagesDurableObjectStorage,
  spaceId: string,
): Promise<boolean> {
  const space = (await storage.get(`space/${spaceId}`)) as CatalogStoredSpaceEntry | undefined;
  return !!space && !space.pending && !space.deletion;
}

/**
 * Whether any owned Page is in Project `spaceId`: active, still being
 * created, or in Trash. The Project's content document is not a Page.
 */
export async function projectHoldsPages(
  storage: PagesDurableObjectStorage,
  spaceId: string,
): Promise<boolean> {
  const { entries } = await locationScan(storage);
  for (const pageId of entries.keys()) if (projectOf(entries, pageId) === spaceId) return true;
  return false;
}

/**
 * Whether an owned Page can hold children: created, not in Trash, and not
 * leaving for Trash.
 */
export async function parentActive(
  storage: PagesDurableObjectStorage,
  parentId: string,
): Promise<boolean> {
  if (await storage.get(`trash/${parentId}`)) return false;
  const parent = (await storage.get(`page/${parentId}`)) as CatalogStoredPageEntry | undefined;
  // A Project content document is not a Page in the tree: no children.
  return !!parent && !parent.pending && !parent.reservation && !parent.project_content;
}

/**
 * The stored location fields of `entry`, unchanged: an entry this Catalog
 * keeps where it is.
 */
const storedLocation = (entry: CatalogStoredPageEntry): Record<string, unknown> =>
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
 */
export async function restoreTarget(
  storage: PagesDurableObjectStorage,
  pageId: string,
): Promise<{ location: Record<string, unknown>; rekeyed: Record<string, string> }> {
  const { entries, contents } = await locationScan(storage);
  if (contents.has(pageId)) {
    const stored = (await storage.get(`page/${pageId}`)) as CatalogStoredPageEntry | undefined;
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

  const placeUnder = (
    parentId: string | null,
    spaceId: string | null = null,
  ): { location: Record<string, unknown>; rekeyed: Record<string, string> } => {
    const root = parentId === null && spaceId ? { space_id: spaceId } : {};
    // A sibling created while this Page was in Trash may hold its old key.
    const taken =
      entry.parent_id !== parentId ||
      (parentId === null && (entry.space_id ?? null) !== spaceId) ||
      siblingsOf(entries, parentId, pageId, spaceId).some(
        (sibling: LocationEntry) => sibling.position === entry.position,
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

/**
 * Puts that give `rekeyed` siblings their new keys, keeping the rest of
 * each stored entry.
 */
export async function rekeyedEntries(
  storage: PagesDurableObjectStorage,
  rekeyed: Record<string, string>,
): Promise<Record<string, CatalogStoredPageEntry>> {
  const puts: Record<string, CatalogStoredPageEntry> = {};
  for (const [pageId, position] of Object.entries(rekeyed)) {
    const entry = (await storage.get(`page/${pageId}`)) as CatalogStoredPageEntry | undefined;
    if (entry && !entry.reservation) puts[`page/${pageId}`] = { ...entry, position };
  }
  return puts;
}

/**
 * Puts that set each trashed Page's `restore_space_id` to `spaceId`, or
 * drop it when `spaceId` is null: a move carries trashed sub-pages to a new
 * container, and a later restore whose parent is gone lands there.
 */
export async function movedTrashEntries(
  storage: PagesDurableObjectStorage,
  pageIds: readonly string[],
  spaceId: string | null,
): Promise<Record<string, CatalogStoredPageEntry>> {
  const puts: Record<string, CatalogStoredPageEntry> = {};
  for (const pageId of pageIds) {
    const entry = (await storage.get(`trash/${pageId}`)) as CatalogStoredPageEntry | undefined;
    if (!entry || entry.reservation) continue;
    const { restore_space_id: _old, ...kept } = entry;
    puts[`trash/${pageId}`] = spaceId ? { ...kept, restore_space_id: spaceId } : kept;
  }
  return puts;
}
