// @ts-check
/**
 * Where a Page lives, as pure functions over one owner's Catalog entries.
 *
 * The owner's Catalog is the only record of location. Every owned Page has one
 * entry, and location is its `parent_id`. A Project's top-level Pages are
 * roots whose entry carries the Project's `space_id`; its other Pages are
 * their descendants. A Page's Project is derived by walking parents to the
 * root. A Project's content document is not a Page in this tree: the Catalog
 * keeps it out of the entries handed to this module.
 *
 * State: `{ revision, entries }`. `revision` is the Catalog's location
 * revision; every location write bumps it, and the D1 projection uses it as a
 * fence. `entries` maps page IDs to entries (a Map or a plain object).
 *
 * Entry:
 * - `page_id`: its own key.
 * - `state`: "active", "pending" (its Page object is still being created) or
 *   "trashed".
 * - `parent_id`: an active owned Page, or null for a root. On a trashed
 *   entry it is a restore hint, not tree membership: the Page has left the
 *   active tree, and the parent it names may be active, trashed, or gone.
 * - `position`: a fractional key among its siblings. Roots without
 *   `space_id` are siblings in Your items; roots with the same `space_id`
 *   are the siblings at that Project's top level.
 * - `space_id`: only on a root: the Project whose top level holds it. On a
 *   trashed root it is the restore hint for that Project.
 * - `restore_parent_id`, `restore_space_id`: only on a trashed entry. Where a
 *   restore returns it: under that parent while it is active, otherwise at
 *   that Project's top level, otherwise in Your items. Both are history from
 *   when the Page was trashed, not live pointers: the parent may since have
 *   been purged or moved, and the Project deleted. A restore must check each
 *   against the current tree (an active parent within MAX_DEPTH, a live
 *   Project) before using it, and fall through to the next when it fails.
 *
 * The Catalog adapter maps these onto its `page/` and `trash/` keys. This
 * module never reads storage, clocks or randomness.
 */
import { BASE_62_DIGITS, generateKeyBetween, generateNKeysBetween } from "fractional-indexing";

/**
 * @typedef {"active" | "pending" | "trashed"} EntryState
 * @typedef {(
 *   | "page_not_found"
 *   | "project_content_protected"
 *   | "placement_cycle"
 *   | "placement_mismatch"
 *   | "page_trashed"
 *   | "parent_unavailable"
 *   | "nesting_depth_exceeded"
 *   | "project_not_found"
 *   | "move_destination_required"
 *   | "invalid_position"
 *   | "position_sibling_unknown"
 * )} MoveRefusalCode
 * @typedef {{
 *   page_id: string;
 *   state: EntryState;
 *   parent_id: string | null;
 *   position: string;
 *   space_id?: string;
 *   restore_parent_id?: string | null;
 *   restore_space_id?: string | null;
 *   [key: string]: unknown;
 * }} LocationEntry
 * @typedef {ReadonlyMap<string, LocationEntry> | Record<string, LocationEntry> | null | undefined} LocationEntriesInput
 * @typedef {"first" | "last" | { before: string; after?: undefined } | { after: string; before?: undefined }} LocationPosition
 * @typedef {{ project_id?: string | null; parent_id?: string | null }} LocationDestination
 * @typedef {{
 *   revision?: number;
 *   entries?: LocationEntriesInput;
 *   projects?: Iterable<string> | Map<string, unknown>;
 *   contents?: Map<string, unknown> | Record<string, unknown>;
 *   [key: string]: unknown;
 * }} LocationState
 * @typedef {(
 *   | { ok: true; root: string; space_id: string | null; depth: number; ancestors: string[] }
 *   | { ok: false; problem: "missing_page" | "missing_parent" | "cycle" | "too_deep"; page_id: string }
 * )} DeriveLocationResult
 * @typedef {(
 *   | { ok: true; position: string; rekeyed: Record<string, string> }
 *   | { ok: false; code: "invalid_position" | "position_sibling_unknown" }
 * )} PositionAmongResult
 * @typedef {{
 *   ok: true;
 *   revision: number;
 *   entries: Record<string, LocationEntry>;
 *   moved: {
 *     page_id: string;
 *     parent_id: string | null;
 *     space_id: string | null;
 *     position: string;
 *     descendants: number;
 *   };
 *   projection: { page_id: string; space_id: string | null }[];
 * }} PlannedMoveWrite
 * @typedef {{ ok: false; code: MoveRefusalCode; message: string }} MoveRefusal
 * @typedef {PlannedMoveWrite | MoveRefusal} PlanMoveResult
 * @typedef {{ code: string; page_id: string; detail?: string }} InvariantViolation
 */

/** Deepest nesting a create or move may produce; a root (a Project's
 * top-level Page, or a Your items root) is at depth 1. */
export const MAX_DEPTH = 9;
/** Deepest chain the model holds. Catalogs written by the location-shape v1
 * build placed a Project's Pages one level below a separate root entry, so
 * until a Catalog's v2 pass runs a stored chain can be one deeper than
 * MAX_DEPTH. Such a chain is read and kept whole; it can't grow (MAX_DEPTH
 * bounds new placements). */
export const MAX_TREE_DEPTH = MAX_DEPTH + 1;

/** @type {readonly EntryState[]} */
export const ENTRY_STATES = Object.freeze(["active", "pending", "trashed"]);

/** Codes a move can be refused with. The API maps each to its HTTP status.
 * @type {readonly MoveRefusalCode[]}
 */
export const MOVE_REFUSALS = Object.freeze([
  "page_not_found",
  "project_content_protected",
  "placement_cycle",
  "placement_mismatch",
  "page_trashed",
  "parent_unavailable",
  "nesting_depth_exceeded",
  "project_not_found",
  "move_destination_required",
  "invalid_position",
  "position_sibling_unknown",
]);

/** Longest position key accepted, matching Page block positions. */
export const MAX_KEY_LENGTH = 512;
/** A move whose new keys would grow past this rebalances its destination
 * instead. Repeated inserts at one spot add about one character per six
 * inserts, so this leaves room well short of MAX_KEY_LENGTH. */
export const REBALANCE_KEY_LENGTH = 256;
const DIGITS = new Set(BASE_62_DIGITS);
/**
 * @param {unknown} value
 * @returns {value is string}
 */
const isId = (value) => typeof value === "string" && value.length > 0;
/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Whether `key` is a fractional-indexing key. Every character must be a
 * base-62 digit: the generator doesn't check that, and a key such as "a0!"
 * would sort where new keys can't land between it and its neighbours. The
 * generator then applies the library's structural rules (head, integer
 * length, no trailing zero), so a key accepted here can't make a later
 * insertion throw.
 * @param {unknown} key
 * @returns {key is string}
 */
export function validPositionKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) return false;
  for (const char of key) if (!DIGITS.has(char)) return false;
  try {
    generateKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

/** Problems with one entry's shape, as strings; empty when it is valid.
 * Unknown fields are allowed so the Catalog can keep title and timestamps on
 * the same record.
 * @param {unknown} entry
 * @param {string} [key]
 * @returns {string[]}
 */
export function entryProblems(entry, key) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    return ["entry is not an object"];
  const record = /** @type {Record<string, unknown>} */ (entry);
  /** @type {string[]} */
  const problems = [];
  if (!isId(record.page_id)) problems.push("page_id must be a non-empty string");
  else if (key !== undefined && key !== record.page_id)
    problems.push("page_id differs from its key");
  if (
    typeof record.state !== "string" ||
    !(/** @type {readonly string[]} */ (ENTRY_STATES).includes(record.state))
  )
    problems.push(`state must be one of ${ENTRY_STATES}`);
  if (record.parent_id !== null && !isId(record.parent_id))
    problems.push("parent_id must be a page ID or null");
  if (record.parent_id === record.page_id) problems.push("parent_id names the entry itself");
  if (!validPositionKey(record.position)) problems.push("position must be a fractional key");
  if ("space_id" in record) {
    if (!isId(record.space_id)) problems.push("space_id must be a Project ID");
    if (record.parent_id !== null) problems.push("space_id belongs only on a root");
  }
  const trashed = record.state === "trashed";
  for (const field of ["restore_parent_id", "restore_space_id"])
    if (field in record) {
      if (!trashed) problems.push(`${field} belongs only on a trashed entry`);
      if (record[field] !== null && !isId(record[field]))
        problems.push(`${field} must be an ID or null`);
    }
  return problems;
}

/** Throw when an entry's shape is invalid.
 * @param {unknown} entry
 * @param {string} [key]
 * @returns {LocationEntry}
 */
export function validateEntry(entry, key) {
  const problems = entryProblems(entry, key);
  if (problems.length) throw new TypeError(`Invalid location entry: ${problems.join("; ")}`);
  return /** @type {LocationEntry} */ (entry);
}

/**
 * @template T
 * @param {ReadonlyMap<string, T> | Record<string, T> | null | undefined} entries
 * @returns {Map<string, T>}
 */
const asMap = (entries) =>
  entries instanceof Map
    ? /** @type {Map<string, T>} */ (entries)
    : new Map(Object.entries(entries ?? {}));

/**
 * Walk from `pageId` to its root. Bounded: it stops after MAX_TREE_DEPTH
 * steps and never revisits an entry, so a corrupt map can't make it loop.
 *
 * Returns `{ ok: true, root, space_id, depth, ancestors }`, with `ancestors`
 * nearest first, or `{ ok: false, problem, page_id }` where `problem` is
 * "missing_page", "missing_parent", "cycle" or "too_deep" and `page_id` names
 * the entry where the walk stopped.
 * @param {LocationEntriesInput} entries
 * @param {string} pageId
 * @returns {DeriveLocationResult}
 */
export function deriveLocation(entries, pageId) {
  const map = asMap(entries);
  const start = map.get(pageId);
  if (!start) return { ok: false, problem: "missing_page", page_id: pageId };
  /** @type {string[]} */
  const ancestors = [];
  const seen = new Set([pageId]);
  let current = start;
  for (let depth = 1; ; depth++) {
    if (depth > MAX_TREE_DEPTH) return { ok: false, problem: "too_deep", page_id: current.page_id };
    if (current.parent_id === null)
      return {
        ok: true,
        root: current.page_id,
        space_id: current.space_id ?? null,
        depth: depth,
        ancestors,
      };
    const parent = map.get(current.parent_id);
    if (!parent) return { ok: false, problem: "missing_parent", page_id: current.page_id };
    if (seen.has(parent.page_id)) return { ok: false, problem: "cycle", page_id: parent.page_id };
    seen.add(parent.page_id);
    ancestors.push(parent.page_id);
    current = parent;
  }
}

/** Child entries by parent ID, in sibling order, for every entry with a
 * parent. Trashed entries are included under whatever parent they record.
 * One pass over the Catalog; a caller that walks many subtrees builds it once
 * and hands it to `subtreeOf`.
 * @param {LocationEntriesInput} entries
 * @returns {Map<string, LocationEntry[]>}
 */
export function childIndex(entries) {
  /** @type {Map<string, LocationEntry[]>} */
  const children = new Map();
  for (const entry of asMap(entries).values()) {
    if (entry.parent_id === null) continue;
    let list = children.get(entry.parent_id);
    if (!list) children.set(entry.parent_id, (list = []));
    list.push(entry);
  }
  for (const list of children.values()) list.sort(siblingOrder);
  return children;
}

/**
 * @param {LocationEntry} a
 * @param {LocationEntry} b
 * @returns {number}
 */
const siblingOrder = (a, b) => compare(a.position, b.position) || compare(a.page_id, b.page_id);

/** The Page and every descendant, top-down, each with its depth below the
 * Page (the Page is 0). It follows every child link, however deep, and visits
 * each entry once, so it ends on corrupt input too: an over-deep chain comes
 * back whole and the caller's depth check sees it. `children` is a
 * `childIndex` of `entries`, built here when the caller has none.
 * @param {LocationEntriesInput} entries
 * @param {string} pageId
 * @param {Map<string, LocationEntry[]>} [children]
 * @returns {{ page_id: string; depth: number }[]}
 */
export function subtreeOf(entries, pageId, children = childIndex(entries)) {
  const map = asMap(entries);
  if (!map.has(pageId)) return [];
  /** @type {{ page_id: string; depth: number }[]} */
  const members = [];
  /** @type {Set<string>} */
  const seen = new Set();
  let level = [pageId];
  for (let depth = 0; level.length; depth++) {
    /** @type {string[]} */
    const next = [];
    for (const id of level) {
      if (seen.has(id)) continue;
      seen.add(id);
      members.push({ page_id: id, depth });
      for (const child of children.get(id) ?? []) next.push(child.page_id);
    }
    level = next;
  }
  return members;
}

/** The derived `space_id` (or null) for every Page in a subtree, top-down.
 * These are the rows the D1 projection rewrites when the subtree's Project
 * changes.
 * @param {LocationEntriesInput} entries
 * @param {string} pageId
 * @returns {{ page_id: string; space_id: string | null }[]}
 */
export function subtreeSpaceIds(entries, pageId) {
  const map = asMap(entries);
  const location = deriveLocation(map, pageId);
  if (!location.ok) return [];
  return subtreeOf(map, pageId).map(({ page_id }) => ({ page_id, space_id: location.space_id }));
}

/** Siblings under `parentId` in order, without trashed entries and without
 * `excludeId`. `parentId` null means roots: those of Project `spaceId`, or
 * of Your items when `spaceId` is null.
 * @param {LocationEntriesInput} entries
 * @param {string | null} parentId
 * @param {string | undefined} [excludeId]
 * @param {string | null} [spaceId]
 * @returns {LocationEntry[]}
 */
export function siblingsOf(entries, parentId, excludeId, spaceId = null) {
  return [...asMap(entries).values()]
    .filter(
      (entry) =>
        entry.parent_id === parentId &&
        entry.state !== "trashed" &&
        entry.page_id !== excludeId &&
        (parentId !== null || (entry.space_id ?? null) === spaceId),
    )
    .sort(siblingOrder);
}

/** Whether `position` has a valid shape: "first", "last", {before: id} or
 * {after: id}.
 * @param {unknown} position
 * @returns {position is LocationPosition}
 */
export function validPosition(position) {
  if (position === "first" || position === "last") return true;
  if (!position || typeof position !== "object" || Array.isArray(position)) return false;
  const record = /** @type {Record<string, unknown>} */ (position);
  const keys = Object.keys(record);
  return keys.length === 1 && ["before", "after"].includes(keys[0]) && isId(record[keys[0]]);
}

/**
 * A key for `position` among `siblings` (sorted by siblingOrder, without the
 * Page being placed). Returns `{ ok: true, position, rekeyed }`, where
 * `rekeyed` maps sibling IDs to new keys, or `{ ok: false, code }`.
 *
 * Equal keys come from concurrent writers in older data or imports. A move
 * leaves its destination with distinct keys: the first sibling of each run
 * of equal keys keeps its key, and every other tied sibling is rekeyed in
 * order, together with the placed Page. Without ties only the placed Page
 * gets a key.
 *
 * If any new key would be longer than REBALANCE_KEY_LENGTH, every sibling
 * and the placed Page get evenly spaced fresh keys instead, in the same
 * order. Keys then stay short however often Pages land in one spot.
 * @param {readonly LocationEntry[]} siblings
 * @param {unknown} [position]
 * @returns {PositionAmongResult}
 */
export function positionAmong(siblings, position = "last") {
  if (!validPosition(position)) return { ok: false, code: "invalid_position" };
  let index;
  if (position === "first") index = 0;
  else if (position === "last") index = siblings.length;
  else {
    const target = position.before ?? position.after;
    const at = siblings.findIndex((sibling) => sibling.page_id === target);
    if (at < 0) return { ok: false, code: "position_sibling_unknown" };
    index = position.before ? at : at + 1;
  }
  // Slots in their final order; null is the placed Page. A sibling keeps its
  // key when it is the first of its run of equal keys. Kept keys are then
  // distinct and increasing, and every other slot gets a fresh key between
  // the kept keys around it.
  /** @type {(LocationEntry | null)[]} */
  const slots = [...siblings.slice(0, index), null, ...siblings.slice(index)];
  const kept = slots.map((slot, i) => slot !== null && !tiedBefore(slots, i));
  /** @type {Record<string, string>} */
  const rekeyed = {};
  let placed = "";
  for (let i = 0; i < slots.length; ) {
    if (kept[i]) {
      i++;
      continue;
    }
    let end = i;
    while (end < slots.length && !kept[end]) end++;
    const lower = i > 0 ? /** @type {LocationEntry} */ (slots[i - 1]).position : null;
    const upper = end < slots.length ? /** @type {LocationEntry} */ (slots[end]).position : null;
    const keys = generateNKeysBetween(lower, upper, end - i);
    for (let j = i; j < end; j++) {
      const slot = slots[j];
      if (slot === null) placed = keys[j - i];
      else rekeyed[slot.page_id] = keys[j - i];
    }
    i = end;
  }
  const lengths = [placed, ...Object.values(rekeyed)].map((key) => key.length);
  if (Math.max(...lengths) <= REBALANCE_KEY_LENGTH) return { ok: true, position: placed, rekeyed };
  const fresh = generateNKeysBetween(null, null, slots.length);
  /** @type {Record<string, string>} */
  const rebalanced = {};
  slots.forEach((slot, i) => {
    if (slot === null) placed = fresh[i];
    else if (slot.position !== fresh[i]) rebalanced[slot.page_id] = fresh[i];
  });
  return { ok: true, position: placed, rekeyed: rebalanced };
}

/** Whether an earlier sibling, skipping the placed Page, has the same key as
 * slot `i`.
 * @param {readonly (LocationEntry | null)[]} slots
 * @param {number} i
 * @returns {boolean}
 */
function tiedBefore(slots, i) {
  const current = slots[i];
  if (current === null) return false;
  for (let j = i - 1; j >= 0; j--) {
    const prev = slots[j];
    if (prev === null) continue;
    return prev.position === current.position;
  }
  return false;
}

/**
 * @param {MoveRefusalCode} code
 * @param {string} message
 * @returns {MoveRefusal}
 */
const refuse = (code, message) => ({ ok: false, code, message });

/**
 * Plan a move as one Catalog write.
 *
 * `destination` is `{ project_id?, parent_id? }`:
 * - `project_id: null` with no parent: a root in Your items.
 * - `project_id: "prj_…"` with no parent: the Project's top level, a root
 *   carrying its `space_id`.
 * - `parent_id`: under that Page. A `project_id` given alongside must match
 *   the parent's Project (null for Your items).
 *
 * `position` is "first", "last" (default), {before: id} or {after: id}.
 *
 * `state.projects` lists the live Project IDs (a Set, array or Map keys);
 * `state.contents` maps each Project content document ID to its Project.
 * Content documents aren't in `entries`; moving one is refused.
 *
 * Returns a refusal `{ ok: false, code, message }` with a code from
 * MOVE_REFUSALS, or `{ ok: true, revision, entries, moved, projection }`:
 * - `revision`: the next location revision.
 * - `entries`: every changed entry by page ID. That's the moved Page, plus
 *   destination siblings rekeyed to repair ties or rebalance long keys.
 *   Descendants never change: their Project follows their ancestors.
 * - `moved`: `{ page_id, parent_id, space_id, position, descendants }`.
 * - `projection`: derived `space_id` rows for the moved subtree, for D1.
 * @param {LocationState | null | undefined} state
 * @param {string} pageId
 * @param {LocationDestination} [destination]
 * @param {unknown} [position]
 * @returns {PlanMoveResult}
 */
export function planMove(state, pageId, destination = {}, position = "last") {
  const map = asMap(state?.entries);
  const revision = state?.revision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new TypeError("revision must be a non-negative integer");
  if (!destination || typeof destination !== "object")
    throw new TypeError("destination must be an object");
  const { project_id: projectId, parent_id: parentArgument } = destination;
  if (projectId !== undefined && projectId !== null && !isId(projectId))
    throw new TypeError("project_id must be a Project ID, null or omitted");
  if (parentArgument !== undefined && parentArgument !== null && !isId(parentArgument))
    throw new TypeError("parent_id must be a page ID, null or omitted");

  const contents = asMap(state?.contents);
  const projects = new Set(
    state?.projects instanceof Map ? state.projects.keys() : (state?.projects ?? []),
  );
  if (contents.has(pageId))
    return refuse(
      "project_content_protected",
      "This is a Project's content. It belongs to its Project and can't be moved",
    );
  const entry = map.get(pageId);
  if (!entry) return refuse("page_not_found", "Page not found");
  if (entry.state === "trashed")
    return refuse("page_trashed", "Restore this Page from Trash before moving it");
  if (projectId === undefined && !parentArgument)
    return refuse(
      "move_destination_required",
      "Name a destination: project_id (null for Your items), parent_id, or both",
    );
  if (!validPosition(position))
    return refuse(
      "invalid_position",
      'position is "first", "last", {"before": page_id} or {"after": page_id}',
    );
  if (typeof position === "object" && (position.before ?? position.after) === pageId)
    return refuse("invalid_position", "position names the Page being moved");

  /** @type {string | null} */
  let parentId = null;
  if (typeof projectId === "string" && !projects.has(projectId))
    return refuse("project_not_found", "Project not found");
  if (parentArgument) {
    if (contents.has(parentArgument))
      return refuse(
        "parent_unavailable",
        "A Project's content can't hold Pages; use project_id for its top level",
      );
    const parent = map.get(parentArgument);
    if (!parent || parent.state !== "active")
      return refuse("parent_unavailable", "The parent Page is missing, pending or in Trash");
    if (projectId !== undefined) {
      const parentLocation = deriveLocation(map, parentArgument);
      if (!parentLocation.ok || parentLocation.space_id !== projectId)
        return refuse(
          "placement_mismatch",
          "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
        );
    }
    parentId = parentArgument;
  }

  const subtree = subtreeOf(map, pageId);
  if (parentId !== null && subtree.some((member) => member.page_id === parentId))
    return refuse("placement_cycle", "A Page can't move under itself or one of its sub-pages");
  let rootDepth = 1;
  /** @type {string | null} */
  let spaceId = parentId === null && typeof projectId === "string" ? projectId : null;
  if (parentId !== null) {
    const parentLocation = deriveLocation(map, parentId);
    if (!parentLocation.ok)
      return refuse("parent_unavailable", "The parent Page's location can't be resolved");
    rootDepth = parentLocation.depth + 1;
    spaceId = parentLocation.space_id;
  }
  const height = Math.max(...subtree.map((member) => member.depth));
  if (rootDepth + height > MAX_DEPTH)
    return refuse(
      "nesting_depth_exceeded",
      `Pages nest at most ${MAX_DEPTH} levels deep, and this move would nest a sub-page deeper`,
    );

  const placed = positionAmong(siblingsOf(map, parentId, pageId, spaceId), position);
  if (!placed.ok)
    return refuse(
      placed.code,
      placed.code === "position_sibling_unknown"
        ? "position names a Page that isn't a sibling at the destination"
        : "Invalid position",
    );

  // Only a root carries space_id: a Project top-level Page gains it, any
  // other placement drops it.
  const { space_id: _space, ...rest } = entry;
  /** @type {Record<string, LocationEntry>} */
  const entries = {
    [pageId]: {
      ...rest,
      parent_id: parentId,
      position: placed.position,
      ...(parentId === null && spaceId ? { space_id: spaceId } : {}),
    },
  };
  // Rekeyed siblings (tie repair or a rebalance) change only their position.
  // Their parent and Project stay the same, so they add no D1 space_id rows:
  // `projection` covers the moved subtree alone.
  for (const [id, key] of Object.entries(placed.rekeyed))
    entries[id] = { .../** @type {LocationEntry} */ (map.get(id)), position: key };
  return {
    ok: true,
    revision: revision + 1,
    entries,
    moved: {
      page_id: pageId,
      parent_id: parentId,
      space_id: spaceId,
      position: placed.position,
      descendants: subtree.length - 1,
    },
    projection: subtree.map(({ page_id }) => ({ page_id, space_id: spaceId })),
  };
}

/** `state` with a planned write applied. The Catalog does the same with one
 * multi-key put.
 * @template {LocationState} S
 * @param {S} state
 * @param {Pick<PlannedMoveWrite, "revision" | "entries">} write
 * @returns {S & { revision: number; entries: Map<string, LocationEntry> }}
 */
export function applyWrite(state, write) {
  const entries = new Map(asMap(state.entries));
  for (const [id, entry] of Object.entries(write.entries)) entries.set(id, entry);
  return { ...state, revision: write.revision, entries };
}

/**
 * Every invariant violation in a Catalog's entries, as `{ code, page_id,
 * detail? }`. Empty when the location model holds:
 * - every entry has a valid shape (`invalid_entry`);
 * - an active or pending entry's parent is an active owned entry
 *   (`missing_parent`, `inactive_parent`). A trashed entry's parent is a
 *   restore hint and may be in any state or gone, so it isn't checked;
 * - no cycles (`placement_cycle`) and no entry deeper than MAX_TREE_DEPTH
 *   (`nesting_depth_exceeded`);
 * - siblings that aren't in Trash have distinct position keys
 *   (`duplicate_position`, reported for each sibling after the first). Roots
 *   are compared within their container: one Project, or Your items;
 * - when `projects` (live Project IDs) is given, every active or pending root
 *   with `space_id` names one of them (`unknown_project`).
 * @param {LocationState | null | undefined} state
 * @param {{ projects?: Iterable<string> | Map<string, unknown> }} [options]
 * @returns {InvariantViolation[]}
 */
export function checkInvariants(state, { projects } = {}) {
  const map = asMap(state?.entries);
  /** @type {InvariantViolation[]} */
  const violations = [];
  /**
   * @param {string} code
   * @param {string} page_id
   * @param {string} [detail]
   */
  const add = (code, page_id, detail) =>
    violations.push(detail === undefined ? { code, page_id } : { code, page_id, detail });
  for (const [key, entry] of map) {
    const problems = entryProblems(entry, key);
    if (problems.length) add("invalid_entry", key, problems.join("; "));
  }
  if (violations.length) return violations;

  for (const entry of map.values()) {
    if (entry.parent_id !== null && entry.state !== "trashed") {
      const parent = map.get(entry.parent_id);
      if (!parent) add("missing_parent", entry.page_id, entry.parent_id);
      else if (parent.state !== "active") add("inactive_parent", entry.page_id, entry.parent_id);
    }
    const location = deriveLocation(map, entry.page_id);
    if (!location.ok && location.problem === "cycle") add("placement_cycle", entry.page_id);
    if (!location.ok && location.problem === "too_deep")
      add("nesting_depth_exceeded", entry.page_id);
  }

  /** @type {Map<string, Set<string>>} */
  const keysByParent = new Map();
  for (const entry of [...map.values()].sort(siblingOrder)) {
    if (entry.state === "trashed") continue;
    const container =
      entry.parent_id === null ? `root:${entry.space_id ?? ""}` : `page:${entry.parent_id}`;
    const keys = keysByParent.get(container) ?? new Set();
    keysByParent.set(container, keys);
    if (keys.has(entry.position)) add("duplicate_position", entry.page_id, entry.position);
    else keys.add(entry.position);
  }

  if (projects) {
    const known = new Set(
      projects instanceof Map ? projects.keys() : Array.isArray(projects) ? projects : projects,
    );
    for (const entry of map.values())
      if (entry.state !== "trashed" && entry.space_id && !known.has(entry.space_id))
        add("unknown_project", entry.page_id, entry.space_id);
  }
  return violations;
}
