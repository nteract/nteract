/** A host-owned, last-observed title projection. Owned listings avoid opening documents; shared references are checked by the host.
 *
 * Keys: `page/<id>` holds active (or pending) owned Pages, `trash/<id>` holds
 * owned Pages in Trash, `shared/<id>` caches Pages shared with this account,
 * `space/<id>` holds Spaces this account owns and `host/deleted/<id>`
 * tombstones permanent deletions. Owned entries are the only record of each
 * Page's location (catalog-location.ts). Trashed entries use a
 * separate prefix so they never consume active listing or quota slots, and so
 * builds that predate Trash do not list them. `host/count/active` and
 * `host/count/trash` count the keys under `page/` and `trash/`
 * (catalog-counts.ts).
 *
 * Callers see Projects. Storage keeps the Space name so a rollback build reads
 * the same records: `space/<id>` entries, `space_id` placement fields and the
 * journal intents that name them.
 */
import { markCatalogIndexDirty } from "./catalog-index.ts";
import { RECEIPT_LIFETIME_MS } from "./operation-journal.ts";
import { operationIntent } from "./operation-intent.ts";
import { locationEntries, projectOf, rekeyedEntries, restoreTarget } from "./catalog-location.ts";
import { MAX_PAGE_TITLE } from "../shared/page-title.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type CountedPrefix = import("./catalog-counts.ts").CountedPrefix;
export type CatalogCounts = import("./catalog-counts.ts").CatalogCounts;
export type OperationIntentState = import("./operation-intent.ts").OperationIntentState;
export type OperationIntentEvent = import("./operation-intent.ts").OperationIntentEvent;
export type OperationIntentEffect = import("./operation-intent.ts").OperationIntentEffect;
export type OperationIntentResponse = import("./operation-intent.ts").OperationIntentResponse;
export type LifecycleSnapshot = import("./operation-intent.ts").PageLifecycleSnapshot;
export type LifecycleOperation = import("./operation-intent.ts").LifecycleOperation;
export type OperationIntentResult = {
  state: OperationIntentState;
  effects: OperationIntentEffect[];
  response?: OperationIntentResponse;
  rejected?: string;
};
export type CatalogStorage = PagesDurableObjectStorage & {
  transaction?: <T>(closure: (txn: CatalogStorage) => Promise<T>) => Promise<T>;
};
export type CountedCatalogStorage = CatalogStorage & {
  counts(): Promise<CatalogCounts | null>;
  rebuildCounts(): Promise<CatalogCounts>;
};
export type CatalogEntry = {
  page_id: string;
  title?: string;
  created_at?: string;
  updated_at?: string;
  pending?: boolean;
  reservation?: LifecycleOperation;
  intent?: string;
  expires_at?: number;
  lifecycle_revision?: number;
  state?: string;
  trashed_at?: string | null;
  trashed_by?: string | null;
  trash_root_id?: string | null;
  space_id?: string | null;
  parent_id?: string | null;
  position?: string;
  restore_space_id?: string | null;
  [key: string]: unknown;
};
export type StoredIntentRow = {
  pending?: boolean;
  forwarded?: boolean;
  expectedRevision?: unknown;
  receipt?: { superseded?: boolean; [key: string]: unknown };
};
export type LifecycleReader = (pageId: string) => Promise<LifecycleSnapshot | null | undefined>;

/**
 * Every entry under `prefix`, read in pages. An account's limit is set per
 * account (page-quota.ts), so no fixed page size covers a whole prefix.
 */
export async function listAll<T = unknown>(
  storage: {
    list(options?: {
      prefix?: string;
      startAfter?: string;
      limit?: number;
    }): Promise<Map<string, unknown>>;
  },
  prefix: string,
  pageSize: number = 500,
): Promise<Map<string, T>> {
  const all: Map<string, T> = new Map();

  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list({ prefix, limit: pageSize, ...(startAfter && { startAfter }) });
    for (const [key, value] of page) all.set(key, value as T);
    if (page.size < pageSize) return all;
    const last = [...page.keys()].at(-1);
    if (last === undefined || (startAfter !== undefined && !(last > startAfter)))
      throw new Error("Catalog storage did not advance past startAfter");
    startAfter = last;
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A title as listings store, order and show it: at most MAX_PAGE_TITLE
 * UTF-16 code units, cut on a code point boundary, with any lone surrogate
 * replaced by U+FFFD. D1 stores text as UTF-8, which has no lone surrogates, so this is
 * the form that reads back the same from D1 and from Catalog entries.
 */
export function catalogTitle(title: unknown): string {
  if (typeof title !== "string") return "Untitled";
  let cut = title.slice(0, MAX_PAGE_TITLE);
  // A surrogate pair split at the limit drops its first half.
  if (/[\uD800-\uDBFF]$/.test(cut) && /^[\uDC00-\uDFFF]/.test(title.slice(MAX_PAGE_TITLE)))
    cut = cut.slice(0, -1);
  return cut.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * A trash time in `Date#toISOString`'s format, the one format listings
 * compare, or null. Another date string or a number is converted, so a Trash
 * key never sorts by its spelling. The Catalog writes this into a `trash/`
 * entry from the host's report, as the index does into its Page row.
 */
export function trashTime(value: unknown): string | null {
  const ms =
    typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export const trashFields = (entry: {
  page_id: string;
  trashed_at?: string | null;
  trashed_by?: string | null;
  trash_root_id?: string | null;
}) => ({
  state: "trashed" as const,
  trashed_at: entry.trashed_at,
  trashed_by: entry.trashed_by,
  trash_root_id: entry.trash_root_id ?? entry.page_id,
});

/**
 * A build without Trash can permanently delete a trashed Page. It writes the
 * owner's tombstone but leaves the `trash/` entry; drop such entries before
 * listing Trash.
 */
export async function pruneTombstonedTrash(storage: PagesDurableObjectStorage): Promise<void> {
  const trash: Map<string, CatalogEntry> = await listAll(storage, "trash/");
  for (const [key, entry] of trash)
    if (await storage.get(`host/deleted/${entry.page_id}`)) await storage.delete(key);
}

export async function refreshCatalogTitle(
  storage: PagesDurableObjectStorage,
  { page_id, title, observed_at }: { page_id: string; title: string; observed_at: string },
): Promise<void> {
  const key = `page/${page_id}`;
  const entry = (await storage.get(key)) as CatalogEntry | undefined;
  // A late title update must never resurrect a deleted page or overwrite a
  // more recently observed projection. Ownership lives in the Page, not here.
  if (!entry || entry.pending || (entry.updated_at && entry.updated_at > observed_at)) return;
  if (entry.title !== title) await storage.put(key, { ...entry, title, updated_at: observed_at });
}

/**
 * Pending trash and restore requests hold a hidden destination slot: a
 * `trash/<id>` or `page/<id>` placeholder that counts toward capacity. A
 * placeholder lasts for one retry lifetime and only while its intent is still
 * pending; anything else is stale and is removed when capacity is counted.
 * The operation-intent machine (operation-intent.ts) owns these rules.
 */
export function lifecycleSlotKey(operation: string, pageId: string): string | undefined {
  if (operation === "delete_page") return `trash/${pageId}`;
  if (operation === "restore_page") return `page/${pageId}`;
  return undefined;
}

/**
 * `placement` records the parent (and a root's Project) a restore returns
 * the Page to, so the leaf guard sees a pending restore.
 */
export function lifecycleSlot(
  operation: string,
  pageId: string,
  intentKey: string,
  now: number = Date.now(),
  placement?: { space_id?: string | null; parent_id?: string | null },
): Record<string, CatalogEntry> {
  const key = lifecycleSlotKey(operation, pageId);
  return key
    ? {
        [key]: {
          page_id: pageId,
          pending: true,
          reservation: operation as LifecycleOperation,
          intent: intentKey,
          expires_at: now + RECEIPT_LIFETIME_MS,
          ...(placement && { space_id: placement.space_id, parent_id: placement.parent_id }),
        },
      }
    : {};
}

/**
 * The operation-intent state stored under `intentKey` for a request that
 * moves `pageId` by `operation`, with the slot it holds. A forwarded intent's
 * fields that live in memory for one request start false.
 */
export async function intentState(
  storage: PagesDurableObjectStorage,
  intentKey: string,
  operation: LifecycleOperation,
  pageId: string,
): Promise<OperationIntentState> {
  const row = (await storage.get(intentKey)) as StoredIntentRow | undefined;
  if (!row) return { name: "absent" };
  if (!row.pending)
    return {
      name: row.receipt?.superseded ? "superseded" : "completed",
      operation,
      receipt: row.receipt ?? {},
    };
  const slotKey = lifecycleSlotKey(operation, pageId);
  const entry = slotKey ? ((await storage.get(slotKey)) as CatalogEntry | undefined) : undefined;

  const slot: "none" | "lapsed" | "entry" | "live" = !slotKey
    ? "none"
    : !entry
      ? "lapsed"
      : !entry.reservation
        ? "entry"
        : entry.intent === intentKey
          ? "live"
          : "lapsed";
  if (row.forwarded) {
    return {
      name: "forwarded",
      operation,
      pageId,
      ...(row.expectedRevision !== undefined && {
        expectedRevision: row.expectedRevision as number,
      }),
      slot,
      retarget: false,
      replayOnly: false,
    };
  }
  return {
    name: "reserved",
    operation,
    pageId,
    ...(row.expectedRevision !== undefined && {
      expectedRevision: row.expectedRevision as number,
    }),
    slot,
  };
}

/**
 * The newest lifecycle revision among this Page's own entries. A
 * projection never replaces it with an older observation.
 */
export async function knownRevision(
  storage: PagesDurableObjectStorage,
  pageId: string,
): Promise<number | undefined> {
  let known: number | undefined;
  for (const key of [`page/${pageId}`, `trash/${pageId}`]) {
    const entry = (await storage.get(key)) as CatalogEntry | undefined;
    if (entry && !entry.reservation) known = Math.max(known ?? 0, entry.lifecycle_revision ?? 0);
  }
  return known;
}

/**
 * The Page's lifecycle state read through `read`, as a machine event. A
 * failed read, or no reader, is unavailable.
 */
async function lifecycleEvent(
  storage: PagesDurableObjectStorage,
  pageId: string,
  read: LifecycleReader | undefined,
): Promise<OperationIntentEvent> {
  let current: LifecycleSnapshot | null | undefined;
  try {
    current = await read?.(pageId);
  } catch {
    current = undefined;
  }
  if (!current) return { type: "lifecycle", unavailable: true };
  const known = current.state === "missing" ? undefined : await knownRevision(storage, pageId);
  return { type: "lifecycle", current, ...(known !== undefined && { known }) };
}

/**
 * Run one capacity count or placement check (`event`) over the slot `entry`
 * stored at `slotKey`. The operation-intent machine decides; this runs its
 * effects and reads the Page through `read(pageId)` when it asks. Returns the
 * machine's last result.
 */
export async function runSlot(
  storage: CatalogStorage,
  slotKey: string,
  entry: CatalogEntry,
  event: OperationIntentEvent,
  read?: LifecycleReader,
): Promise<OperationIntentResult> {
  const { reservation: operation, page_id: pageId, intent: intentKey } = entry;
  let state = await intentState(
    storage,
    intentKey as string,
    operation as LifecycleOperation,
    pageId,
  );
  for (;;) {
    const result = operationIntent.step(state, event);
    if (result.rejected) throw new Error(`Slot ${slotKey} can't take ${event.type}`);

    let next: OperationIntentEvent | undefined;
    for (const effect of result.effects) {
      if (effect.type === "release_slot") await storage.delete(slotKey);
      else if (effect.type === "project") await projectLifecycle(storage, pageId, effect.current);
      else if (effect.type === "read_lifecycle") next = await lifecycleEvent(storage, pageId, read);
      else throw new Error(`A slot check can't run ${effect.type}`);
    }
    if (!next) return result;
    state = result.state;
    event = next;
  }
}

/**
 * Count the reservation slot at `slotKey`, if there is one, as countCapacity
 * would: a stale one is released, and a forwarded one past its lifetime is
 * read against its Page. Capacity checks read stored counts and leave other
 * Pages' slots alone, so a caller that would act on a slot counts it first.
 */
export async function countSlot(
  storage: CatalogStorage,
  slotKey: string,
  { now = Date.now(), current }: { now?: number; current?: LifecycleReader } = {},
): Promise<void> {
  const entry = (await storage.get(slotKey)) as CatalogEntry | undefined;
  if (!entry?.reservation) return;
  await runSlot(
    storage,
    slotKey,
    entry,
    { type: "count", expired: !((entry.expires_at ?? 0) > now) },
    current,
  );
}

/**
 * Entries that count toward a prefix's capacity. Each reservation is a
 * `count` for its intent: a stale or never-forwarded expired slot is removed,
 * and a forwarded one past its lifetime is read against the Page, which
 * settles it into the real entry or releases it. `current(pageId)` reads that
 * state; without an answer the slot keeps counting.
 */
export async function countCapacity(
  storage: CatalogStorage,
  prefix: string,
  { now = Date.now(), current }: { now?: number; current?: LifecycleReader } = {},
): Promise<number> {
  const entries: Map<string, CatalogEntry> = await listAll(storage, prefix);
  let count = 0;
  for (const [key, entry] of entries) {
    if (!entry.reservation) {
      count++;
      continue;
    }

    const event: OperationIntentEvent = {
      type: "count",
      expired: !((entry.expires_at ?? 0) > now),
    };
    const { response } = await runSlot(storage, key, entry, event, current);
    if (response && "counted" in response && response.counted) count++;
  }
  return count;
}

/**
 * Whether `prefix` has room for one more entry within `limit`, and the count
 * that decided it. `storage` is countedStorage (catalog-counts.ts). Its stored count covers every
 * key, reservations included, so a count below the limit answers at once. At
 * or above the limit, or before the count is first stored, countCapacity
 * counts exactly (removing stale reservations as it goes) and the stored
 * counts are rebuilt from what remains. `slotKey` names the caller's own
 * reservation slot; it is counted first, as a full count would, so a stale
 * one never reads as taken.
 */
export async function capacityFor(
  storage: CountedCatalogStorage,
  prefix: CountedPrefix,
  limit: number,
  {
    now = Date.now(),
    current,
    slotKey,
  }: { now?: number; current?: LifecycleReader; slotKey?: string } = {},
): Promise<{ room: boolean; count: number }> {
  if (slotKey) await countSlot(storage, slotKey, { now, current });
  const stored = await storage.counts();
  if (stored && stored[prefix] < limit) return { room: true, count: stored[prefix] };
  const count = await countCapacity(storage, prefix, { now, current });
  await storage.rebuildCounts();
  return { room: count < limit, count };
}

export async function releaseLifecycleSlot(
  storage: PagesDurableObjectStorage,
  operation: string,
  pageId: string,
  intentKey: string,
): Promise<void> {
  const key = lifecycleSlotKey(operation, pageId);
  if (key && ((await storage.get(key)) as CatalogEntry | undefined)?.intent === intentKey)
    await storage.delete(key);
}

/**
 * The lifecycle revision this account last observed for an owned Page.
 */
export async function observedLifecycleRevision(
  storage: PagesDurableObjectStorage,
  pageId: string,
): Promise<number> {
  for (const key of [`page/${pageId}`, `trash/${pageId}`]) {
    const entry = (await storage.get(key)) as CatalogEntry | undefined;
    if (entry && !entry.reservation) return entry.lifecycle_revision ?? 0;
  }
  return 0;
}

/**
 * Project the Page's current lifecycle state into the owner's index. The
 * Page record stays authoritative. A retry may replay an older receipt, so
 * this always uses the Page's current state and ignores older revisions.
 *
 * `marked` says the caller already marked the Page for the index
 * (catalog-index.ts `markPagesForIndex`), so the account isn't marked
 * dirty. `now` is the observation time; pass the one the caller's D1 rows
 * carry (`lifecycleIndexItem`), so both sources hold the same `updated_at`.
 */
export async function projectLifecycle(
  storage: CatalogStorage,
  pageId: string,
  current: LifecycleSnapshot & {
    title?: string;
    trashed_at?: string | null;
    trashed_by?: string | null;
    trash_root_id?: string | null;
  },
  options: { marked?: boolean; now?: string } = {},
): Promise<void> {
  // One transaction: a crash leaves the Page in the listing it was in or the
  // one it moves to, never both and never neither. Storage without
  // transactions writes in order.
  if (typeof storage.transaction !== "function")
    return projectEntries(storage, pageId, current, options);
  return storage.transaction((transaction) =>
    projectEntries(transaction, pageId, current, options),
  );
}

/**
 * This Page's own entry, `page/` or `trash/`, without reservations.
 */
async function knownEntries(
  storage: PagesDurableObjectStorage,
  pageId: string,
): Promise<CatalogEntry[]> {
  const [active, trashed] = await Promise.all([
    storage.get(`page/${pageId}`),
    storage.get(`trash/${pageId}`),
  ]);
  return [active, trashed].filter(
    (entry) => entry && !(entry as CatalogEntry).reservation,
  ) as CatalogEntry[];
}

/**
 * The fields a projection of `current` writes to the Page's entry, from the
 * entry it had. Location fields stay as they were.
 */
function projectedBase(
  entry: CatalogEntry,
  pageId: string,
  current: LifecycleSnapshot & { title?: string; trashed_at?: string | null },
  now: string,
): CatalogEntry {
  return {
    ...entry,
    page_id: pageId,
    title: catalogTitle(current.title ?? entry.title),
    created_at: entry.created_at ?? trashTime(current.trashed_at) ?? now,
    updated_at: entry.updated_at && entry.updated_at > now ? entry.updated_at : now,
    lifecycle_revision: current.revision ?? 0,
  };
}

/**
 * What D1 should hold once `projectLifecycle(storage, pageId, current,
 * { now })` lands: `{ entry, state }` for catalog-index.ts
 * `indexOwnedEntries`, or null when the projection changes nothing because
 * the Catalog already holds a newer revision.
 */
export async function lifecycleIndexItem(
  storage: PagesDurableObjectStorage,
  pageId: string,
  current: LifecycleSnapshot & { title?: string; trashed_at?: string | null },
  now: string,
): Promise<{ entry: CatalogEntry; state: "active" | "trashed" | "deleted" } | null> {
  if (current.state === "deleted")
    return {
      entry: { page_id: pageId, lifecycle_revision: current.revision ?? 0 },
      state: "deleted",
    };
  if (current.state !== "active" && current.state !== "trashed") return null;
  const known = await knownEntries(storage, pageId);
  if (known.some((entry) => (entry.lifecycle_revision ?? 0) > (current.revision ?? 0))) return null;
  const entry = projectedBase(known[0] ?? { page_id: pageId }, pageId, current, now);
  return current.state === "trashed"
    ? { entry: { ...entry, trashed_at: trashTime(current.trashed_at) }, state: "trashed" }
    : { entry, state: "active" };
}

async function projectEntries(
  storage: CatalogStorage,
  pageId: string,
  current: LifecycleSnapshot & {
    title?: string;
    trashed_at?: string | null;
    trashed_by?: string | null;
    trash_root_id?: string | null;
  },
  { marked = false, now }: { marked?: boolean; now?: string } = {},
): Promise<void> {
  // Every projection changes which listing holds the Page. Unless the caller
  // marked the Page, the D1 index reconciles from these entries.
  if (!marked) await markCatalogIndexDirty(storage);
  if (current.state === "deleted") {
    await storage.put(`host/deleted/${pageId}`, true);
    await storage.delete(`page/${pageId}`);
    await storage.delete(`trash/${pageId}`);
    return;
  }
  const known = await knownEntries(storage, pageId);
  if (known.some((entry) => (entry.lifecycle_revision ?? 0) > (current.revision ?? 0))) return;
  const {
    pending: _pending,
    reservation: _reservation,
    state: _state,
    trashed_at: _at,
    trashed_by: _by,
    trash_root_id: _root,
    ...entry
  } = known[0] ?? { page_id: pageId };
  // Each transition is a newer observation: owner reconciliation compares
  // these timestamps, so an older index write cannot win over it. Location
  // stays this Catalog's: the entry keeps its parent and position.
  const { restore_space_id: restoreSpaceId, ...kept } = entry;
  const base = projectedBase(kept, pageId, current, now ?? new Date().toISOString());
  if (current.state === "trashed") {
    // A sub-page records its Project, which a restore needs if its parent
    // is gone by then. A root carries its own space_id.
    const spaceId =
      restoreSpaceId ?? (base.parent_id ? projectOf(await locationEntries(storage), pageId) : null);
    await storage.put(`trash/${pageId}`, {
      ...base,
      ...trashFields({ ...current, page_id: pageId, trashed_at: trashTime(current.trashed_at) }),
      ...(spaceId && { restore_space_id: spaceId }),
    });
    await storage.delete(`page/${pageId}`);
  } else if (current.state === "active") {
    // An active Page has an active parent: a restore whose parent is in
    // Trash or gone returns to the top level.
    const { location, rekeyed } = await restoreTarget(storage, pageId);
    const { space_id: _space, ...rest } = base;
    await storage.put({
      ...(await rekeyedEntries(storage, rekeyed)),
      [`page/${pageId}`]: { ...rest, ...location },
    });
    await storage.delete(`trash/${pageId}`);
  } else throw new TypeError("Unknown Page lifecycle state");
}
