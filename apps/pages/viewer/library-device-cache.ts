// The library's last first page on this device, per account, so a reload
// paints the rows (and their card previews) before the server answers.
//
// What is stored, and where. One record per account in IndexedDB database
// `pages-library-cache`, object store `bytes`, key `library/v1/<principal>`:
// the first page `list_pages` last returned to that account in this browser
// for the library's default view (All, Last activity, no search, no Project),
// and the `page_cards` answers for those rows. It is a rebuildable device
// cache, never normative: every fact in it is a copy of a server answer, the
// next answer replaces it, and deleting it loses nothing but the head start.
// The local Page catalog (local-catalog.ts) is a different database and is
// never touched from here.
//
// What a record may hold:
// - At most the first page (DEVICE_ROWS_MAX rows), in the server's order.
// - An owned row keeps what a library row draws: `page_id`, `title` (at most
//   DEVICE_TITLE_MAX code points), `updated_at`, `content_updated_at` and
//   `project_id`.
// - A row shared with the account keeps only its place: `page_id`, its two
//   times and `held: true`. No title, Project or card. A share can be revoked
//   at any time, and the in-tab cache (listing-cache.ts) already limits a
//   shared title to 5 minutes after it was shown; a device copy that outlives
//   the tab would stretch that. The held slot keeps the grid's shape until the
//   server confirms the row, and a row it no longer lists disappears then.
// - A card for an owned row, as `page_cards` returned it, with the
//   `content_updated_at` it was asked for (`at`), dropped when its JSON takes
//   more than DEVICE_CARD_MAX_BYTES. A card names its image routes, so the
//   browser's HTTP cache can serve the bytes; the bytes aren't stored here.
//
// A sibling projects/v1 record holds Home's owned Project summaries.
// It ages from its own verified list_projects answer, independently of the
// rows and loose_count. Shared Project names and roles never go to disk.
// Streamed images bypass the HTTP cache. A separate thumbnails/v1 record
// keeps up to five rasters per account for one day. They are never returned
// by read() or used for a device paint. Only a new authorized listing can
// supply the matching Page and versioned URL (listing-cache.ts).
//
// Who reads it. A record is read only by key, and the key is built from the
// principal the session named, so a read can't happen before the session
// answers and another account on this browser never reads it. A record
// whose principal or version doesn't match its key reads as nothing. The
// version is in the key: a format change reads nothing from old records and
// `clear` removes them; nothing migrates.
//
// How long a record lives. A record paints for DEVICE_RECORD_MAX_AGE_MS
// (14 days) after `saved_at`, the time the server last listed its rows to
// this account here. Only `write` (a fresh first page) sets it: a card
// answer, a Trash patch or a rename leaves it, so nothing but the server
// listing the rows again extends their life. A record past the limit, or
// with a `saved_at` that is missing, not a finite number, or more than
// DEVICE_CLOCK_SKEW_MS ahead of the clock, reads as nothing, and `read`
// removes it. So an account that stops using a browser leaves nothing
// painted there for more than two weeks, and a return after months starts
// from the server.
//
// Failure. Every operation resolves; none throws. A read that fails, stalls
// or finds nothing leaves the library as it is without the cache (the
// listing machine ignores a read that lands after the server's answer).
import { isProjectId } from "../shared/routes.ts";
import { FIRST_SCREEN_CARDS, THUMBNAIL_MAX_BYTES } from "../shared/card-stream.ts";
import { Store } from "./store.ts";
import {
  THUMBNAIL_AGE_MS,
  type Thumbnail,
  type ThumbnailSlots,
  type StreamSlot,
} from "./thumbnail.ts";
import { LocalStore } from "./local-store.ts";

export type DeviceOwnedRow = {
  page_id: string;
  title: string;
  updated_at: string | null;
  content_updated_at: string | null;
  project_id: string | null;
  held?: undefined;
  shared?: undefined;
};
export type DeviceHeldRow = {
  page_id: string;
  shared: true;
  held: true;
  updated_at: string | null;
  content_updated_at: string | null;
};
export type DeviceRow = DeviceOwnedRow | DeviceHeldRow;
export type DeviceRowInput = {
  page_id?: unknown;
  title?: unknown;
  updated_at?: unknown;
  content_updated_at?: unknown;
  project_id?: unknown;
  shared?: unknown;
  held?: unknown;
  [key: string]: unknown;
};
export type DeviceCardData = { blocks: unknown[]; [key: string]: unknown };
export type DeviceStoredCardEntry = { at: string | null; card: DeviceCardData };
export type DeviceCardUpdate = { id: string; at?: string | null; card: unknown };
export type DeviceCardReadEntry = { id: string; at: string | null; card: DeviceCardData };
export type DeviceRecord = {
  v: number;
  principal: string;
  saved_at: number;
  rows: DeviceRow[];
  looseCount?: number;
  cards: Record<string, DeviceStoredCardEntry>;
};
export type ReadDeviceRecord = {
  rows: DeviceRow[];
  cards: DeviceCardReadEntry[];
  looseCount?: number;
  projects?: DeviceProject[];
};
type DeviceProject = {
  project_id: string;
  title: string;
  updated_at: string | null;
  page_count?: number;
};

export const LIBRARY_DEVICE_DATABASE = "pages-library-cache";
/** The record format. A new one reads nothing from the old. */
export const LIBRARY_DEVICE_VERSION = 1;
/** Every key this module writes, any version. */
export const LIBRARY_DEVICE_PREFIX = "library/";
/** The most rows a record keeps: list_pages' first page in the library. */
export const DEVICE_ROWS_MAX = 50;
/** The longest title a record keeps, in code points (model/page-card.ts
 * CARD_TITLE_MAX). */
export const DEVICE_TITLE_MAX = 300;
/** The largest card a record keeps, as UTF-8 JSON. Stored cards are at most
 * 8 KiB of blocks (CARD_BLOCKS_MAX_BYTES); this leaves room for the rest. */
export const DEVICE_CARD_MAX_BYTES = 12 * 1024;
/** How long after the server last listed its rows a record still paints. */
export const DEVICE_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** How far ahead of this clock a record's `saved_at` may be (another tab's
 * clock, a small correction) before it reads as nothing. */
export const DEVICE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** How long `clear` waits for IndexedDB before it lets a sign-out go on. */
export const DEVICE_CLEAR_DEADLINE_MS = 1_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The record key for `principal`, in this version.
 */
export const deviceKey = (principal: string): string =>
  `${LIBRARY_DEVICE_PREFIX}v${LIBRARY_DEVICE_VERSION}/${encodeURIComponent(principal)}`;

const projectsKey = (principal: string) =>
  LIBRARY_DEVICE_PREFIX + "projects/v1/" + encodeURIComponent(principal);
const THUMBNAILS = LIBRARY_DEVICE_PREFIX + "thumbnails/";
const thumbnailKey = (principal: string) => THUMBNAILS + "v1/" + encodeURIComponent(principal);

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

const clip = (value: unknown, max: number): string => {
  if (typeof value !== "string") return "";
  const points = Array.from(value);
  return points.length > max ? points.slice(0, max).join("") : value;
};

const count = (n: unknown): number | undefined =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

// A bounded presentation hint only. Never feed it into ProjectList or use
// it to determine membership, creation rights, or the active Project.
function summaries(input: unknown): DeviceProject[] {
  if (!Array.isArray(input)) return [];
  const projects = new Map<string, DeviceProject>();
  for (const item of input.slice(0, 100)) {
    if (!isProjectId(item?.project_id)) continue;
    projects.set(item.project_id, {
      project_id: item.project_id,
      title: clip(item.title, DEVICE_TITLE_MAX),
      updated_at: text(item.updated_at)?.slice(0, 40) ?? null,
      page_count: count(item.page_count),
    });
  }
  return [...projects.values()];
}

/**
 * The rows a record keeps for a first page of list_pages items.
 */
export function storedRows(
  items: readonly (DeviceRowInput | null | undefined)[] | null | undefined,
): DeviceRow[] {
  const rows: DeviceRow[] = [];

  const seen: Set<string> = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (rows.length >= DEVICE_ROWS_MAX) break;
    const id = item?.page_id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    const times = {
      updated_at: text(item?.updated_at),
      content_updated_at: text(item?.content_updated_at),
    };
    rows.push(
      item?.shared === true
        ? { page_id: id, shared: true, held: true, ...times }
        : {
            page_id: id,
            title: clip(item?.title, DEVICE_TITLE_MAX),
            ...times,
            project_id: text(item?.project_id),
          },
    );
  }
  return rows;
}

/**
 * A card as a record keeps it, or null when it is too large or isn't one.
 */
export function storedCard(card: unknown): DeviceCardData | null {
  if (!card || typeof card !== "object") return null;
  const candidate = card as { blocks?: unknown };
  if (!Array.isArray(candidate.blocks)) return null;
  let json;
  try {
    json = JSON.stringify(card);
  } catch {
    return null;
  }
  if (encoder.encode(json).length > DEVICE_CARD_MAX_BYTES) return null;
  return JSON.parse(json) as DeviceCardData;
}

/**
 * Whether `record` is within its age limit at `now` (ms since the epoch).
 */
export function recordFresh(record: unknown, now: number = Date.now()): boolean {
  const obj = record as { saved_at?: unknown } | null | undefined;
  const saved = obj?.saved_at;
  if (typeof saved !== "number" || !Number.isFinite(saved)) return false;
  return saved <= now + DEVICE_CLOCK_SKEW_MS && now - saved <= DEVICE_RECORD_MAX_AGE_MS;
}

/**
 * A record's rows and cards for `principal` at `now`, or null when it isn't
 * one this build reads for them, or it is past its age limit. Cards come
 * back as `[{ id, at, card }]`, for owned rows only.
 */
export function readRecord(
  value: unknown,
  principal: string,
  now: number = Date.now(),
): ReadDeviceRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.v !== LIBRARY_DEVICE_VERSION || record.principal !== principal) return null;
  if (!recordFresh(record, now)) return null;
  if (!Array.isArray(record.rows)) return null;
  const rows = storedRows(
    record.rows.map((row) => {
      const entry = row as DeviceRowInput | null | undefined;
      return entry?.held ? { ...entry, shared: true } : { ...entry, shared: false };
    }),
  );
  const owned = new Set(rows.filter((row) => !row.held).map((row) => row.page_id));

  const cards: DeviceCardReadEntry[] = [];
  const rawCards =
    record.cards && typeof record.cards === "object"
      ? (record.cards as Record<string, unknown>)
      : {};
  for (const [id, entry] of Object.entries(rawCards)) {
    if (!owned.has(id) || !entry || typeof entry !== "object") continue;
    const cardEntry = entry as { card?: unknown; at?: unknown };
    const card = storedCard(cardEntry.card);
    if (card) cards.push({ id, at: text(cardEntry.at), card });
  }
  const looseCount = count(record.looseCount);
  return { rows, cards, ...(looseCount !== undefined && { looseCount }) };
}

/**
 * The record for `items`, keeping `previous` cards for rows still listed
 * with the same content time.
 */
export function nextRecord(
  principal: string,
  items: readonly DeviceRowInput[] | null | undefined,
  previous: DeviceRecord | null = null,
  savedAt: number = Date.now(),
): DeviceRecord {
  const rows = storedRows(items);

  const cards: Record<string, DeviceStoredCardEntry> = {};
  const old = previous?.principal === principal ? (previous.cards ?? {}) : {};
  for (const row of rows) {
    const entry = old[row.page_id];
    if (!row.held && entry && entry.at === row.content_updated_at) cards[row.page_id] = entry;
  }
  return { v: LIBRARY_DEVICE_VERSION, principal, saved_at: savedAt, rows, cards };
}

/**
 * `record` with `entries` (`[{ id, at, card }]`, a null card dropping its
 * entry) applied to its owned rows, or null when nothing changes.
 */
export function withCards(
  record: DeviceRecord | null | undefined,
  entries: readonly DeviceCardUpdate[] | null | undefined,
): DeviceRecord | null {
  if (!record) return null;
  const owned = new Map(
    (record.rows ?? []).filter((row) => !row.held).map((row) => [row.page_id, row]),
  );

  const cards: Record<string, DeviceStoredCardEntry> = { ...record.cards };
  let changed = false;
  for (const { id, at = null, card } of entries ?? []) {
    const row = owned.get(id);
    if (!row || row.content_updated_at !== at) continue;
    const kept = storedCard(card);
    if (kept) {
      cards[id] = { at, card: kept };
      changed = true;
    } else if (cards[id]) {
      delete cards[id];
      changed = true;
    }
  }
  return changed ? { ...record, cards } : null;
}

/**
 * `record` without `pageId`, or null when it doesn't list it.
 */
export function withoutPage(
  record: DeviceRecord | null | undefined,
  pageId: string,
): DeviceRecord | null {
  if (!record?.rows?.some((row) => row.page_id === pageId)) return null;
  const { [pageId]: _gone, ...cards } = record.cards ?? {};
  return {
    ...record,
    looseCount: undefined,
    rows: record.rows.filter((row) => row.page_id !== pageId),
    cards,
  };
}

/**
 * `record` with `pageId`'s title, or null when nothing changes. Held rows
 * keep no title.
 */
export function withTitle(
  record: DeviceRecord | null | undefined,
  pageId: string,
  title: unknown,
): DeviceRecord | null {
  if (typeof title !== "string") return null;
  const next = clip(title, DEVICE_TITLE_MAX);
  if (!record?.rows?.some((row) => row.page_id === pageId && !row.held && row.title !== next))
    return null;
  return {
    ...record,
    rows: record.rows.map((row) =>
      row.page_id === pageId && !row.held ? { ...row, title: next } : row,
    ),
  };
}

const decode = (bytes: unknown): DeviceRecord | null => {
  if (!(bytes instanceof Uint8Array)) return null;
  try {
    return JSON.parse(decoder.decode(bytes)) as DeviceRecord | null;
  } catch {
    return null;
  }
};

const encode = (record: DeviceRecord): Uint8Array => encoder.encode(JSON.stringify(record));

/** The device cache over one LocalStore. */
export class LibraryDeviceCache {
  #store: LocalStore;

  #clearDeadline: number;

  #now: () => number;

  /**
   * `now()` is the wall clock in ms since the epoch: `saved_at` has to mean
   *  the same thing across reloads. Tests pass their own.
   */
  constructor({
    store = new LocalStore({ database: LIBRARY_DEVICE_DATABASE }),
    clearDeadlineMs = DEVICE_CLEAR_DEADLINE_MS,
    now = Date.now,
  }: {
    store?: LocalStore;
    clearDeadlineMs?: number;
    now?: () => number;
  } = {}) {
    this.#store = store;
    this.#clearDeadline = clearDeadlineMs;
    this.#now = now;
  }

  /**
   * Return this account's rows and cards, plus owned Projects on Home.
   * The two records expire independently, so Projects can arrive with no
   * rows. Remove expired records and return null if neither survives.
   */
  async read(principal: string | null | undefined, home = true): Promise<ReadDeviceRecord | null> {
    if (!principal) return null;
    try {
      const [bytes, projects] = await Promise.all([
        this.#store.load(deviceKey(principal)),
        home ? this.#readProjects(principal) : [],
      ]);
      const value = decode(bytes);
      if (value?.principal === principal && !recordFresh(value, this.#now()))
        void this.remove(principal);
      const page = readRecord(value, principal, this.#now());
      return projects.length ? { ...(page ?? { rows: [], cards: [] }), projects } : page;
    } catch {
      return null;
    }
  }

  async #readProjects(principal: string): Promise<DeviceProject[]> {
    const key = projectsKey(principal);
    try {
      const bytes = await this.#store.load(key);
      if (!bytes) return [];
      const record = JSON.parse(decoder.decode(bytes));
      if (record?.principal !== principal) return [];
      if (recordFresh(record, this.#now())) return summaries(record.projects);
      await this.#store.remove(key);
    } catch {}
    return [];
  }

  async writeProjects(principal: string, projects: readonly { role?: unknown; owner?: unknown }[]) {
    const key = projectsKey(principal);
    try {
      const owned = summaries(projects.filter((p) => p?.role === "owner" && p.owner === principal));
      if (!owned.length) await this.#store.remove(key);
      else
        await this.#store.save(
          key,
          encoder.encode(JSON.stringify({ principal, saved_at: this.#now(), projects: owned })),
        );
    } catch {}
  }

  async readThumbnails(principal: string) {
    const key = thumbnailKey(principal);
    try {
      const bytes = await this.#store.load(key);
      if (!bytes || bytes.length > FIRST_SCREEN_CARDS * THUMBNAIL_MAX_BYTES * 2) return;
      const record = JSON.parse(decoder.decode(bytes));
      if (record?.principal !== principal || !Number.isFinite(record.at)) return;
      const age = this.#now() - record.at;
      if (age < 0 || age >= THUMBNAIL_AGE_MS) {
        void this.#store.remove(key).catch(() => {});
        return;
      }
      if (!Array.isArray(record.images) || record.images.length > FIRST_SCREEN_CARDS) return;
      const slots: StreamSlot[] = [];
      for (const { id, url, theme, src } of record.images) {
        // Storage cannot choose a network URL or an active document type.
        if (
          typeof id !== "string" ||
          typeof url !== "string" ||
          (theme !== "dark" && theme !== "light") ||
          typeof src !== "string" ||
          src.length > 32 + 4 * Math.ceil(THUMBNAIL_MAX_BYTES / 3) ||
          !/^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(src)
        )
          continue;
        slots.push({ id, url, theme, store: new Store<Thumbnail>({ name: "ready", theme, src }) });
      }
      if (slots.length) return { age, slots };
    } catch {}
    return undefined;
  }

  async writeThumbnails(principal: string, slots: ThumbnailSlots, age: number) {
    const images = slots.flatMap((slot) => {
      const state = slot?.store.snapshot();
      return slot && state?.name === "ready"
        ? [{ id: slot.id, url: slot.url, theme: state.theme, src: state.src }]
        : [];
    });
    if (!images.length) return;
    const record = { principal, at: this.#now() - age, images };
    try {
      await this.#store.save(thumbnailKey(principal), encoder.encode(JSON.stringify(record)));
    } catch {}
  }

  /**
   * Read, change and write `principal`'s record in one transaction.
   *  `change(record | null)` returns the record to store, or null to leave
   *  it as it is. Resolves whether it wrote.
   */
  #update(
    principal: string,
    change: (record: DeviceRecord | null) => DeviceRecord | null,
  ): Promise<boolean> {
    const key = deviceKey(principal);

    const operation: (records: IDBObjectStore, done: (value: boolean) => void) => IDBRequest = (
      records,
      done,
    ) => {
      const request = records.get(key);
      request.onsuccess = () => {
        const current = decode(request.result);
        const next = change(current?.principal === principal ? current : null);
        if (next) records.put(encode(next), key);
        done(!!next);
      };
      return request;
    };
    return this.#store.run("readwrite", operation).catch(() => false);
  }

  /**
   * Store `items`, the first page of the default view the server just
   *  returned to `principal`. An empty page removes the record.
   */
  write(
    principal: string | null | undefined,
    items: readonly DeviceRowInput[] | null | undefined,
    looseCount?: number,
  ): Promise<boolean> {
    if (!principal) return Promise.resolve(false);
    if (!Array.isArray(items) || items.length === 0) return this.remove(principal);
    return this.#update(principal, (previous) => ({
      ...nextRecord(principal, items, previous, this.#now()),
      looseCount: count(looseCount),
    }));
  }

  /**
   * Keep `page_cards` answers (`[{ id, at, card }]`) for rows the record
   *  holds; a null card drops what it kept. It leaves `saved_at`: a card
   *  answer never extends the life of rows the server hasn't listed again,
   *  and a record past its limit takes no cards.
   */
  writeCards(principal: string | null | undefined, entries: unknown): Promise<boolean> {
    if (!principal || !Array.isArray(entries) || !entries.length) return Promise.resolve(false);
    const updates = entries as readonly DeviceCardUpdate[];
    return this.#update(principal, (record) =>
      record && recordFresh(record, this.#now()) ? withCards(record, updates) : null,
    );
  }

  /**
   * Remove `principal`'s record.
   */
  remove(principal: string | null | undefined): Promise<boolean> {
    if (!principal) return Promise.resolve(false);
    return this.#store.remove(deviceKey(principal)).then(
      () => true,
      () => false,
    );
  }

  /**
   * Apply `change` to every record this version holds.
   */
  #each(change: (record: DeviceRecord | null) => DeviceRecord | null): Promise<number> {
    const prefix = `${LIBRARY_DEVICE_PREFIX}v${LIBRARY_DEVICE_VERSION}/`;

    const operation: (records: IDBObjectStore, done: (value: number) => void) => IDBRequest = (
      records,
      done,
    ) => {
      const request = records.openCursor(IDBKeyRange.lowerBound(prefix));
      let count = 0;
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || typeof cursor.key !== "string" || !cursor.key.startsWith(prefix)) {
          done(count);
          return;
        }
        const next = change(decode(cursor.value));
        if (next) {
          cursor.update(encode(next));
          count++;
        }
        cursor.continue();
      };
      return request;
    };
    return this.#store.run("readwrite", operation).catch(() => 0);
  }

  /**
   * Drop `pageId` from every account's record (it moved to Trash or its
   *  host hid it).
   */
  async forget(pageId: string): Promise<number> {
    // Like the rows, clear across accounts. Discard the bounded batches
    // rather than decoding another account's images to inspect their IDs.
    const [count] = await Promise.all([
      this.#each((record) => withoutPage(record, pageId)),
      this.#removePrefix(THUMBNAILS),
    ]);
    return count;
  }

  /**
   * Show `title` for `pageId` wherever an owned row holds it.
   */
  retitle(pageId: string, title: string): Promise<number> {
    return this.#each((record) => withTitle(record, pageId, title));
  }

  /**
   * Remove every record, every account and version. Resolves true once
   *  IndexedDB committed the removal, false when it failed or took longer
   *  than the deadline (a sign-out doesn't wait on a stalled database).
   */
  clear(): Promise<boolean> {
    const removal = this.#removePrefix(LIBRARY_DEVICE_PREFIX);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.#clearDeadline);
    });
    return Promise.race([removal, deadline]).finally(() => clearTimeout(timer));
  }

  #removePrefix(prefix: string) {
    const operation: (records: IDBObjectStore, done: (value: boolean) => void) => IDBRequest = (
      records,
      done,
    ) => {
      const request = records.openCursor(IDBKeyRange.lowerBound(prefix));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || typeof cursor.key !== "string" || !cursor.key.startsWith(prefix)) {
          done(true);
          return;
        }
        cursor.delete();
        cursor.continue();
      };
      return request;
    };
    return this.#store.run("readwrite", operation).catch(() => false);
  }

  /**
   * Every key this module holds, for tests and the browser check.
   */
  keys(): Promise<string[]> {
    return this.#store.list(LIBRARY_DEVICE_PREFIX).catch(() => []);
  }
}

/** This browser's library device cache. */
export const libraryDevice = new LibraryDeviceCache();
