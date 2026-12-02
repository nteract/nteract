// @ts-check
// Interprets listing-machine.mjs for the Pages library and /projects, and
// projects their rows.
//
// The store holds the machine state and the rows on screen. A page of rows
// reaches the store only through the machine's `show` effect (or `paint`, for
// rows remembered from earlier in this tab), so a superseded request can't
// overwrite a newer one.
//
// The library's default view also paints from the device cache
// (library-device-cache.mjs) when its record lands before the first page;
// the machine's `read` and `recall` effects run that, keyed like a request,
// so a late, superseded or abandoned read never reaches the store.
//
// A listing does nothing while disconnected: React connects it on mount and
// disconnects it on unmount. Disconnecting abandons every request in flight,
// so a reply that lands after the screen is gone, or after the account
// changed, never reaches the store, the banner or `onShown`. Whatever a reply
// says besides its rows (list_pages' `quota` and `principal`) is handed on
// from the same `show` effect, so it follows the same rule.
import { Subject, asyncScheduler, debounceTime } from "rxjs";
import { failureMessage } from "./alerts.mjs";
import { listingMachine } from "./listing-machine.mjs";
import { Store } from "./store.mjs";
import { matchingPages } from "./page-list.mjs";
import {
  LIBRARY_DEFAULTS,
  libraryRequest,
  normalizePagesQuery,
  pageLinkPath,
  pageTitleSlug,
  projectPath,
  unlistedCopyShows,
} from "../shared/routes.mjs";

/**
 * @typedef {import("rxjs").SchedulerLike} SchedulerLike
 * @typedef {import("./listing-machine.mjs").ListingParams} ListingParams
 * @typedef {import("./listing-machine.mjs").ListingState} ListingState
 * @typedef {import("./listing-machine.mjs").ListingEvent} ListingEvent
 * @typedef {import("./listing-machine.mjs").ListingEffect} ListingEffect
 * @typedef {import("../shared/routes.mjs").LibraryViewInput} LibraryViewInput
 * @typedef {import("../shared/routes.mjs").PageListingLike} PageListingLike
 * @typedef {{
 *   page_id: string;
 *   title?: string | null;
 *   updated_at?: string | null;
 *   content_updated_at?: string | null;
 *   project_id?: string | null;
 *   shared?: boolean;
 *   held?: boolean;
 *   pending?: boolean;
 *   registered?: boolean;
 *   owned?: boolean;
 *   [key: string]: unknown;
 * }} ListingPageItem
 * @typedef {{
 *   project_id: string;
 *   title?: string | null;
 *   description?: string | null;
 *   [key: string]: unknown;
 * }} ListingProjectItem
 * @typedef {{
 *   next_cursor?: unknown;
 *   pages?: ListingPageItem[];
 *   projects?: ListingProjectItem[];
 *   principal?: string | null;
 *   quota?: unknown;
 *   [key: string]: unknown;
 * }} ListingToolResult
 * @typedef {(name: string, args: Record<string, unknown>) => Promise<unknown>} ListingToolCall
 */

/**
 * @template [T=unknown]
 * @typedef {{
 *   items?: readonly T[] | unknown;
 *   cursor?: unknown;
 *   principal?: unknown;
 *   quota?: unknown;
 * }} ListingFetchResult
 */

/**
 * @template T
 * @typedef {{
 *   items: readonly T[];
 *   principal: string | null;
 *   quota: unknown;
 *   revision: number | undefined;
 * }} ListingStoredAnswer
 */

/**
 * @template T
 * @typedef {{
 *   rows: readonly T[];
 *   cards?: unknown;
 * }} ListingRecalledRecord
 */

/**
 * @template T
 * @typedef {{
 *   state: ListingState;
 *   items: readonly T[];
 * }} ListingSnapshot
 */

/**
 * @template T
 * @typedef {{
 *   read: (params: ListingParams) => readonly T[] | null | undefined;
 *   write: (
 *     params: ListingParams | undefined,
 *     items: readonly T[],
 *     principal: string | null,
 *     revision: number | undefined,
 *   ) => void;
 *   revision?: () => number;
 *   deviceView?: (params: ListingParams) => boolean;
 *   device?: { read: () => Promise<unknown> } | null;
 * }} ListingCacheLike
 */

/**
 * @template T
 * @typedef {{
 *   fetch: (request: { params: ListingParams; cursor: string | null }) => ListingFetchResult<T> | Promise<ListingFetchResult<T>>;
 *   report?: (message: string) => void;
 *   idOf: (item: T) => string;
 *   cache?: ListingCacheLike<T> | null;
 *   onShown?: (info: { items: readonly T[]; principal: string | null; quota: unknown; append: boolean }) => void;
 *   onRecalled?: (record: ListingRecalledRecord<T>) => void;
 * }} ListingOptions
 */

/** Rows per list_pages request in the library. */
export const PAGES_PER_REQUEST = 50;
/** list_projects' largest page. */
export const PROJECTS_PER_REQUEST = 100;
/** How long typing pauses before a search runs. */
export const SEARCH_DEBOUNCE_MS = 250;

/** @type {Readonly<{ state: ListingState; items: readonly never[] }>} */
const EMPTY = Object.freeze({ state: listingMachine.initial, items: Object.freeze([]) });
const DEFAULT_PARAMS = libraryRequest(LIBRARY_DEFAULTS);

/** Appended rows keep the first occurrence of each id: an edit during
 * pagination can move a row onto the next page.
 * @template T
 * @param {readonly T[]} items
 * @param {readonly T[]} next
 * @param {(item: T) => string} idOf
 * @returns {readonly T[]} */
export function appendRows(items, next, idOf) {
  const seen = new Set(items.map(idOf));
  const added = next.filter((item) => {
    const id = idOf(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return added.length ? [...items, ...added] : items;
}

/** @template [T=Record<string, unknown>] */
export class Listing {
  /** @type {Store<ListingSnapshot<T>>} */
  store = new Store(/** @type {ListingSnapshot<T>} */ (EMPTY));
  /** @type {ListingOptions<T>["fetch"]} */
  #fetch;
  /** @type {(message: string) => void} */
  #report;
  /** @type {(item: T) => string} */
  #idOf;
  /** @type {ListingCacheLike<T> | null} */
  #cache;
  /** @type {(info: { items: readonly T[]; principal: string | null; quota: unknown; append: boolean }) => void} */
  #onShown;
  /** @type {(record: ListingRecalledRecord<T>) => void} */
  #onRecalled;
  /** @type {() => string} */
  #newKey;
  /** @type {Map<string, ListingStoredAnswer<T>>} */
  #results = new Map();
  /** Device records read for a request, by key, until `recall` paints them.
   * @type {Map<string, ListingRecalledRecord<T>>} */
  #recalled = new Map();
  /** @type {Subject<string>} */
  #searches = new Subject();
  /** @type {number} */
  #debounce;
  /** @type {SchedulerLike} */
  #scheduler;
  // Bumped by each disconnect; a request keeps the value it started under
  // and settles only while that value is current.
  #connection = 0;
  #connected = false;
  /**
   * - fetch({ params, cursor }): one page as `{ items, cursor }`, cursor null
   *   at the end. A rejection reports `failed`. `params` is normalized
   *   (libraryRequest), so equal params mean the same rows.
   * - report(message): show a failure in the screen's banner.
   * - idOf(item): a row's stable id.
   *   A page may also name the `principal` that answered it and carry the
   *   account's `quota`.
   * - cache: `{ read(params), write(params, items, principal, revision),
   *   revision() }` (listing-cache.mjs scope), or null. A load whose params
   *   it holds rows for paints them while the first page is fetched again;
   *   each first page shown is written back with the principal that answered
   *   it and the cache revision its request began under, so a patch made
   *   while it was in flight wins.
   *   When the cache scope has a `device` and `deviceView(params)` holds, a
   *   load with nothing in memory also reads the device record (`recall`):
   *   its rows paint if they land before the first page does.
   * - onShown({ items, principal, quota, append }): a page the machine
   *   accepted, as it reaches the screen. A superseded or abandoned reply
   *   never gets here.
   * - onRecalled({ rows, cards }): the device record whose rows just
   *   painted, for the grid's cards. Same rule: only a painted record.
   * @param {ListingOptions<T>} options
   * @param {{
   *   newKey?: () => string;
   *   debounce?: number;
   *   scheduler?: SchedulerLike;
   * }} [timing]
   */
  constructor(
    { fetch, report = () => {}, idOf, cache = null, onShown = () => {}, onRecalled = () => {} },
    {
      newKey = () => crypto.randomUUID(),
      debounce = SEARCH_DEBOUNCE_MS,
      scheduler = asyncScheduler,
    } = {},
  ) {
    this.#fetch = fetch;
    this.#report = report;
    this.#idOf = idOf;
    this.#cache = cache;
    this.#onShown = onShown;
    this.#onRecalled = onRecalled;
    this.#newKey = newKey;
    this.#debounce = debounce;
    this.#scheduler = scheduler;
  }
  /** Run typed searches while connected. Returns the disconnect, for a React
   * effect's cleanup.
   * @returns {() => void} */
  connect() {
    const connection = this.#connection;
    this.#connected = true;
    const subscription = this.#searches
      .pipe(debounceTime(this.#debounce, this.#scheduler))
      .subscribe((query) => {
        const params = this.params();
        if (query !== params.query) this.load({ ...params, query });
      });
    return () => {
      subscription.unsubscribe();
      if (connection !== this.#connection) return;
      this.#connection++;
      this.#connected = false;
      this.#results.clear();
      this.#recalled.clear();
    };
  }
  snapshot() {
    return this.store.snapshot();
  }
  /** What the listing lists, or would list first: the defaults until a load.
   * @returns {ListingParams} */
  params() {
    const state = this.snapshot().state;
    return state.name === "idle" ? DEFAULT_PARAMS : state.params;
  }
  /** List `params` from its first page now, superseding any request in
   * flight. Params follow libraryRequest, so the request, the address and
   * Back agree. Rows this tab showed for `params` before paint first;
   * otherwise, for the view the device keeps, rows from the device paint if
   * they land before the first page.
   * @param {LibraryViewInput} [params]
   * @returns {boolean} */
  load(params = DEFAULT_PARAMS) {
    if (!this.#connected) return false;
    const next = libraryRequest(params);
    /** @type {"restore" | "recall" | "load"} */
    const type = this.#cache?.read(next)?.length
      ? "restore"
      : this.#cache?.device && this.#cache.deviceView?.(next)
        ? "recall"
        : "load";
    return this.#dispatch({ type, key: this.#newKey(), params: next });
  }
  /** List `query`, with the other params unchanged, once typing pauses
   * (while connected).
   * @param {unknown} query */
  search(query) {
    this.#searches.next(normalizePagesQuery(query));
  }
  /** The next page, or a retry of the one that stalled.
   * @returns {boolean} */
  more() {
    if (!this.#connected) return false;
    return this.#dispatch({ type: "more", key: this.#newKey() });
  }
  /**
   * @param {ListingEvent} event
   * @returns {boolean}
   */
  #dispatch(event) {
    const result = listingMachine.step(this.snapshot().state, event);
    if (result.rejected) return false;
    this.store.update((current) => ({ ...current, state: result.state }));
    for (const effect of result.effects) this.#run(effect);
    return true;
  }
  /** @param {ListingEffect} effect */
  #run(effect) {
    switch (effect.type) {
      case "fetch":
        return this.#request(effect);
      case "paint": {
        const items = this.#cache?.read(effect.params) ?? [];
        this.store.update((current) => ({ ...current, items }));
        return;
      }
      case "read":
        return this.#readDevice(effect.key);
      case "recall": {
        const record = this.#recalled.get(effect.key);
        this.#recalled.delete(effect.key);
        this.store.update((current) => ({ ...current, items: record?.rows ?? [] }));
        if (record) this.#onRecalled(record);
        return;
      }
      case "show": {
        const answer =
          this.#results.get(effect.key) ?? /** @type {ListingStoredAnswer<T>} */ (EMPTY_ANSWER);
        this.#results.delete(effect.key);
        const { items } = answer;
        if (!effect.append) {
          const state = this.snapshot().state;
          this.#cache?.write(
            state.name === "idle" ? undefined : state.params,
            items,
            answer.principal,
            answer.revision,
          );
        }
        this.store.update((current) => ({
          ...current,
          items: effect.append ? appendRows(current.items, items, this.#idOf) : items,
        }));
        const { revision: _revision, ...shown } = answer;
        this.#onShown({ ...shown, append: effect.append });
        return;
      }
      case "report":
        return this.#report(effect.message);
    }
    const unknownEffect = /** @type {{ type?: unknown }} */ (effect);
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
  /** Read the device record for the request under `key`. A read that fails,
   * finds nothing, or lands after a disconnect sends nothing; one that lands
   * after the first page is refused by the machine.
   * @param {string} key */
  #readDevice(key) {
    const connection = this.#connection;
    const device = this.#cache?.device;
    if (!device) return;
    Promise.resolve()
      .then(() => device.read())
      .then(
        (raw) => {
          const record = /** @type {ListingRecalledRecord<T> | null | undefined} */ (raw);
          if (connection !== this.#connection || !record?.rows?.length) return;
          this.#recalled.set(key, record);
          if (!this.#dispatch({ type: "device", key })) this.#recalled.delete(key);
        },
        () => {},
      );
  }
  /** @param {{ key: string; params: ListingParams; cursor: string | null }} request */
  #request({ key, params, cursor }) {
    const connection = this.#connection;
    const revision = this.#cache?.revision?.();
    const current = () => connection === this.#connection;
    /** @type {ListingFetchResult<T> | Promise<ListingFetchResult<T>>} */
    let pending;
    try {
      pending = this.#fetch({ params, cursor });
    } catch (error) {
      pending = Promise.reject(error);
    }
    Promise.resolve(pending).then(
      (page) => {
        if (!current()) return;
        this.#results.set(key, {
          items: Array.isArray(page?.items) ? /** @type {readonly T[]} */ (page.items) : [],
          principal: typeof page?.principal === "string" && page.principal ? page.principal : null,
          quota: page?.quota ?? null,
          revision,
        });
        const next = typeof page?.cursor === "string" && page.cursor ? page.cursor : null;
        if (!this.#dispatch({ type: "loaded", key, cursor: next })) this.#results.delete(key);
      },
      (error) => {
        if (!current()) return;
        const err = /** @type {{ code?: unknown } | null | undefined} */ (error);
        const code = typeof err?.code === "string" && err.code ? err.code : null;
        this.#dispatch({ type: "failed", key, message: failureMessage(error), code });
      },
    );
  }
}

/** @type {Readonly<ListingStoredAnswer<never>>} */
const EMPTY_ANSWER = Object.freeze({
  items: Object.freeze([]),
  principal: null,
  quota: null,
  revision: undefined,
});

/**
 * @param {ListingToolResult | null | undefined} result
 * @returns {string | null}
 */
const nextCursor = (result) =>
  typeof result?.next_cursor === "string" && result.next_cursor ? result.next_cursor : null;

/** One library request: the Pages the account can open, narrowed by
 * list_pages' title search, `access` and `project_id`, in its `sort` order.
 * Defaults stay off the wire, so the plain listing is the bare call. The
 * page carries the answer's `principal` and `quota` for the Listing to hand
 * on once it shows the page.
 * @param {ListingToolCall} call
 * @param {{ limit?: number }} [options] */
export const pagesRequest =
  (call, { limit = PAGES_PER_REQUEST } = {}) =>
  /** @param {{ params?: LibraryViewInput; cursor?: string | null }} request */
  async ({ params, cursor }) => {
    const { query, access, sort, projectId } = libraryRequest(params);
    const result = /** @type {ListingToolResult} */ (
      await call("list_pages", {
        limit,
        ...(query ? { query } : {}),
        ...(access ? { access } : {}),
        ...(sort !== LIBRARY_DEFAULTS.sort ? { sort } : {}),
        ...(projectId ? { project_id: projectId } : {}),
        ...(cursor ? { cursor } : {}),
      })
    );
    return {
      items: result.pages ?? [],
      cursor: nextCursor(result),
      principal: result.principal ?? null,
      quota: result.quota ?? null,
    };
  };

/** One /projects request. list_projects has no search or filter, so
 * `params` is unused. `first()`, when given, answers the first page: the
 * shell's shared list_projects request (project-list.mjs), so /projects and
 * the shell never ask for it twice.
 * @param {ListingToolCall} call
 * @param {{ limit?: number; first?: () => Promise<unknown> }} [options] */
export const projectsRequest =
  (call, { limit = PROJECTS_PER_REQUEST, first } = {}) =>
  /** @param {{ cursor?: string | null }} request */
  async ({ cursor }) => {
    const result = /** @type {ListingToolResult} */ (
      !cursor && first
        ? await first()
        : await call("list_projects", { limit, ...(cursor ? { cursor } : {}) })
    );
    return { items: result.projects ?? [], cursor: nextCursor(result) };
  };

/**
 * When a Page was last active: the time the Last activity sort orders by, so
 * the Last activity column and the date groups agree with the row order.
 * list_pages items carry `content_updated_at` (when the Page host last
 * accepted a content change, or null) and `updated_at` (when the catalog
 * entry last changed: a rename, move or share). The server's `activity_at`
 * key is `content_updated_at || updated_at` (worker/catalog-index.mjs
 * activityKey); a local draft carries only `updated_at`.
 * @param {{ content_updated_at?: string | null; updated_at?: string | null } | null | undefined} page
 * @returns {string | null}
 */
export const activityAt = (page) => page?.content_updated_at || page?.updated_at || null;

/** A library row uses only the Project placement disclosed by the host.
 * Direct-only shares omit placement; Project members can retain it.
 * `local` marks a copy only this browser lists
 * (deviceRows): `pending` when it has never reached the server. `held`
 * marks a shared row's place from the device cache: no title, no link and
 * no card until the server lists it again (library-device-cache.mjs).
 * @param {ListingPageItem} page
 * @param {Map<string, string>} [projectTitles]
 * @param {{ local?: boolean }} [options] */
export function pageRow(page, projectTitles = new Map(), { local = false } = {}) {
  const projectId = page.project_id ?? null;
  const held = page.held === true;
  return {
    id: page.page_id,
    title: held ? "" : page.title || "Untitled",
    held,
    // A link carries the title's slug, and opening it in place pushes the
    // same address (onOpen's `slug`).
    href: pageLinkPath(page),
    slug: pageTitleSlug(page.title),
    activityAt: activityAt(page),
    // The grid keys a card by it, so an edit since the last ask asks again.
    contentUpdatedAt: page.content_updated_at ?? null,
    project: projectId
      ? {
          id: projectId,
          title: projectTitles.get(projectId) || "Project",
          href: projectPath(projectId),
        }
      : null,
    shared: page.shared === true,
    local: local ? (page.pending ? "pending" : "copy") : null,
  };
}

/**
 * The local catalog's Pages (local-catalog.mjs) the library shows above the
 * server's rows: copies with edits the host hasn't confirmed, and, when the
 * listing failed (offline), every copy this browser holds. They show on All
 * and Your items with no Project filter, since they carry no Project. The
 * server's search can't see them, so a search keeps those whose title holds
 * it (matchingPages, the Browse picker's rule). A copy the server rows
 * already hold shows once, as the server's row.
 *
 * A pending copy of a Page someone else owns (`owned: false`) shows only as
 * the server's row (or the device's held row for it): once the account
 * loses access the server stops listing it, and nothing else here can tell
 * (unlistedCopyShows). A copy of the account's own Page, or of unknown
 * ownership, still shows above, since the server's first page says nothing
 * about the Pages after it. Offline, ownership narrows nothing: every copy
 * shows on All, and pending copies show on Your items too.
 *
 * The ordering rule, from the first paint on: the server's order (its live
 * answer, or the device's copy of its last one) is the order. A pending copy
 * the server order holds shows once, in the server's place; one it doesn't
 * hold shows above it, most recently changed first. Because the device copy
 * paints first, a pending Page the server already lists never starts above
 * the grid and then jumps into it.
 *
 * A Project's content document (`contents`, its document IDs) is never a
 * Page: the server never lists it, so its local copy would otherwise look
 * like a draft forever. `contents` comes from list_projects, so a copy can
 * still show until that answers, if it fails, or past its first 100 Projects.
 * @template {PageListingLike & { title?: string | null }} T
 * @param {readonly T[] | null | undefined} local
 * @param {readonly { page_id: string }[]} items
 * @param {Pick<ListingParams, "projectId" | "access" | "query">} view
 * @param {{ failed?: boolean; contents?: Iterable<string> }} [options]
 * @returns {T[]}
 */
export function deviceRows(local, items, view, { failed = false, contents = new Set() } = {}) {
  if (view.projectId || view.access === "shared") return [];
  const listed = new Set([...items.map((page) => page.page_id), ...contents]);
  const kept = (local ?? []).filter(
    (page) =>
      !listed.has(page.page_id) &&
      (failed ? Boolean(page.pending) || view.access === null : unlistedCopyShows(page)),
  );
  return view.query ? matchingPages(kept, view.query) : kept;
}

/** Project titles by ID, for the Project label on library rows.
 * @param {readonly { project_id: string; title?: string | null }[] | null | undefined} projects
 * @returns {Map<string, string>} */
export const projectTitles = (projects) =>
  new Map((projects ?? []).map((project) => [project.project_id, project.title || "Untitled"]));

/** A /projects row.
 * @param {ListingProjectItem} project */
export function projectRow(project) {
  return {
    id: project.project_id,
    title: project.title || "Untitled",
    description: (project.description ?? "").trim(),
    href: projectPath(project.project_id),
  };
}

/** What a listing screen shows besides its rows.
 * @param {{ state: ListingState; items: readonly unknown[] }} snapshot */
export function listingView({ state, items }) {
  const params = state.name === "idle" ? DEFAULT_PARAMS : state.params;
  const busy = state.name === "idle" || state.name === "loading";
  return {
    // The first page is on its way and nothing from an earlier search shows.
    loading: busy && items.length === 0,
    // A new search runs while the previous rows still show.
    searching: busy && items.length > 0,
    // Rows remembered from earlier in this tab, or kept on this device, show
    // while their first page is fetched again. Nothing says so: they are the
    // rows the account saw.
    refreshing: state.name === "refreshing" || state.name === "revalidating",
    failed: state.name === "failed" || state.name === "kept",
    // The first page failed over device rows: the account's own rows stay.
    kept: state.name === "kept",
    // The server's code for a failed first page, or null.
    failureCode: state.name === "failed" || state.name === "kept" ? state.code : null,
    empty: state.name === "ready" && items.length === 0,
    canLoadMore: state.name === "ready" && state.cursor !== null,
    loadingMore: state.name === "more",
    stalled: state.name === "stalled",
    query: params.query,
    params,
  };
}
